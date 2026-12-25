import { IpcError } from '@shared/ipcError';
import { MQ_DRIVERS, type DriverSpec } from '../../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../../drivers/install';
import { loadDriverModule } from '../../../drivers/loader';
import { broadcastToAll } from '../../lifecycle';
import { createConnectionOwnerRegistry } from '../../connectionOwners';
import {
  IpcChannels,
  MQ_KINDS,
  type MqBinding,
  type MqConsumerGroup,
  type MqConsumerGroupDetail,
  type MqDestination,
  type MqEvent,
  type MqExchangeType,
  type MqKind,
  type MqMessage,
  type MqMetricsGroup,
  type MqOffsetResetMode
} from '@shared/types';

/**
 * 消息队列连接驱动（统一契约，主进程常驻）。
 * 驱动只维护下载链接：用户点击「下载驱动」后从下载源拉取单文件到 userData/drivers，
 * 运行时不做本地兜底复制。
 */
export interface MqDriver {
  close(): Promise<void>;
  /** 列队列/主题/交换机（含降级提示） */
  listDestinations(): Promise<{ destinations: MqDestination[]; error?: string }>;
  /** 拉取最近 N 条消息（ActiveMQ 为订阅等待新消息） */
  tail(
    destination: string,
    count: number,
    destType?: 'queue' | 'topic' | 'exchange'
  ): Promise<MqMessage[]>;
  /** 带累计字节上限的 tail：超出上限时停止拼接并如实上报 truncated */
  tailWithLimit?: (
    destination: string,
    count: number,
    destType?: 'queue' | 'topic' | 'exchange'
  ) => Promise<{ messages: MqMessage[]; truncated: boolean }>;
  /** 发送消息 */
  publish(
    destination: string,
    body: string,
    headers?: Record<string, string>,
    key?: string,
    /** 目标类型（RabbitMQ 区分交换机/队列；ActiveMQ 区分 topic（MULTICAST 队列）；Kafka topic） */
    destType?: 'queue' | 'topic' | 'exchange',
    /** 持久化消息（deliveryMode=2，broker 重启后保留；仅 RabbitMQ 生效，其余类型忽略） */
    persist?: boolean,
    /**
     * 延迟/定时投递（毫秒，相对当前时间；仅 RocketMQ 生效 → deliveryTimestamp 定时消息）。
     * handler 层已钳制 1~3 天（RocketMQ timerMaxDelaySec 默认上限）。
     */
    delayMs?: number
  ): Promise<void>;
  /** 清空队列消息（purge；RabbitMQ / ActiveMQ 实现，其余类型提示不支持） */
  purge?: (destination: string) => Promise<void>;
  /** 删除单条消息（内容匹配，滚动遍历；仅 RabbitMQ 实现，其余类型提示不支持） */
  deleteMessage?: (destination: string, body: string) => Promise<boolean>;
  /** 交换机绑定管理（仅 RabbitMQ 实现，其余类型提示不支持） */
  listBindings?: (exchange: string) => Promise<MqBinding[]>;
  bindQueue?: (exchange: string, queue: string, routingKey: string) => Promise<void>;
  unbindQueue?: (exchange: string, queue: string, routingKey: string) => Promise<void>;
  /** 创建队列/主题（RabbitMQ / ActiveMQ / Kafka 实现；ActiveMQ destType 区分队列（ANYCAST）与主题（MULTICAST）） */
  createQueue?: (
    name: string,
    opts?: {
      durable?: boolean;
      args?: Record<string, unknown>;
      destType?: 'queue' | 'topic';
      /** Kafka 主题分区数（默认 1） */
      numPartitions?: number;
      /** Kafka 主题副本数（默认 1；须 ≤ 分区数，且 ≤ 集群 broker 数，由 broker 校验） */
      replicationFactor?: number;
    }
  ) => Promise<void>;
  /** 删除队列（RabbitMQ / ActiveMQ 实现，其余类型提示不支持） */
  deleteQueue?: (name: string) => Promise<void>;
  /** 创建交换机（仅 RabbitMQ 实现，其余类型提示不支持） */
  createExchange?: (
    name: string,
    type: MqExchangeType,
    opts?: { durable?: boolean }
  ) => Promise<void>;
  /** 删除交换机（仅 RabbitMQ 实现，其余类型提示不支持） */
  deleteExchange?: (name: string) => Promise<void>;
  /**
   * 列出消费组（仅 Kafka 实现；max 为组数上限，超出截断）。
   * `truncated` 必须如实上报：消费组数量是运维用来判断「有没有组被漏看」的依据，
   * 若只返回前 max 条而不说明，UI 会把截断列表当成全集（漏掉的组永远看不见）。
   * 未实现 = 该类型不支持消费组。
   */
  listConsumerGroups?: (max: number) => Promise<{ groups: MqConsumerGroup[]; truncated: boolean }>;
  /** 消费组详情：成员 + 各分区位点与堆积（仅 Kafka 实现） */
  describeConsumerGroup?: (groupId: string) => Promise<MqConsumerGroupDetail>;
  /** 重置消费组位点（仅 Kafka 实现，危险操作）；返回受影响分区数 */
  resetOffsets?: (
    groupId: string,
    topic: string,
    mode: MqOffsetResetMode,
    offset?: number
  ) => Promise<number>;
  /**
   * 采集监控指标（按类型能力差异极大，未实现 = 该类型取不到指标）。
   * 实现方应尽量多给，取不到的字段省略而不是伪造 0——「没有数据」和「数量为零」必须能区分。
   */
  metrics?: () => Promise<MqMetricsGroup[]>;
}

/** 活跃连接池：id → 连接（主进程常驻，按配置 id 管理） */
export const connections = new Map<string, MqDriver>();

/**
 * 广播 MQ 连接池变化（建立 / 断开 / 掉线后调用；负载为当前在线连接 id 列表）。
 * 多连接可同时在线：渲染层侧栏状态点与面板「已连接」状态据此镜像连接池
 * （对齐 db / ssh 模块的 CONNECTED_CHANGED 模式，取代「单当前连接」语义）。
 */
export function broadcastMqConnectedIds(): void {
  broadcastToAll(IpcChannels.MQ_CONNECTED_CHANGED, [...connections.keys()]);
}

/**
 * 连接 id → 类型（friendlyMqError 按类型给差异化提示用）。
 * 连接池只存驱动实例，handler 的操作期错误映射需要知道 kind——
 * 在此并列登记（与 connections 同生命周期：建连成功记入，断开/失败移除）。
 */
const connectionKinds = new Map<string, MqKind>();

/** 连接 id → 类型登记（操作期错误映射用；与连接池同生命周期） */
export function registerConnectionKind(id: string, kind: MqKind): void {
  connectionKinds.set(id, kind);
}

export function unregisterConnectionKind(id: string): void {
  connectionKinds.delete(id);
}

/** 取连接类型（指标面板按类型给能力说明用；未登记返回 undefined） */
export function connectionKindOf(id: string): MqKind | undefined {
  return connectionKinds.get(id);
}

/**
 * 操作期错误人性化映射：handler catch 里替代裸 safeString（英文原始错误直出）。
 * kind 取建连时登记的类型；phase 固定 operate（超时文案指向操作而非建连）。
 */
export function friendlyMqOperateError(id: string, error: unknown): string {
  return friendlyMqError(error, connectionKinds.get(id), 'operate');
}

/**
 * 连接归属：连接 id → 发起该连接的渲染上下文（实现见 ../../connectionOwners.ts）。
 * MqDriver 是驱动层契约（rabbit/kafka/activemq 各自实现），不适合塞入 owner 字段，
 * 故用并列映射维护，与 connections 同生命周期。用途：渲染上下文失效时按归属回收。
 */
const ownerRegistry = createConnectionOwnerRegistry();

/** 登记连接归属（建连成功时调用） */
export const bindConnectionOwner = ownerRegistry.bind;

/** 该渲染上下文发起且仍在线的连接 id */
export const connectionIdsOwnedBy = ownerRegistry.idsOwnedBy;

/** 单次 MQ 操作超时：连接半死/心跳超时等异常态下驱动调用可能永不返回，超时兜底保证渲染层必得反馈 */
export const MQ_OP_TIMEOUT_MS = 10_000;

/**
 * 驱动操作超时包装：连接半死时 amqplib createChannel / Management API 等调用可能永不返回，
 * 统一超时兜底保证渲染层点击必有反馈（不会「无反应」）。
 * 注意：内部等待（如 Kafka/ActiveMQ tail 的订阅窗口）必须小于本超时，避免先触发兜底。
 */
export function withMqTimeout<T>(run: () => Promise<T>, fallbackError: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return Promise.race([
    run(),
    new Promise<never>((_, reject) => {
      // 超时打 IpcError('timeout')：渲染层可程序化区分超时与其他失败（@shared/ipcError）
      timer = setTimeout(() => reject(new IpcError('timeout', fallbackError)), MQ_OP_TIMEOUT_MS);
    })
  ]).finally(() => {
    // 竞速已完成：清理定时器，避免高频操作下事件循环堆积滞留定时器
    if (timer) clearTimeout(timer);
  });
}

/**
 * 建连专用超时包装：超时后中止信号并回收迟到的连接句柄。
 * Promise.race 不会取消底层拨号，迟到的 buildDriver 结果若无人 close 会留下 socket/心跳/定时器；
 * signal 供回调判断「本次建连是否已超时」，onLateResolve 负责关闭迟到的驱动。
 * @param run 建连任务，接收超时时中止的信号
 * @param fallbackError 超时展示文案
 * @param onLateResolve 超时后迟到成功时的清理回调（同步或异步）
 * @returns 建连结果；超时抛 IpcError('timeout')
 */
export function withMqConnectTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  fallbackError: string,
  onLateResolve?: (value: T) => void | Promise<void>
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;
  const task = (async (): Promise<T> => {
    try {
      const value = await run(controller.signal);
      if (timedOut) {
        // 超时已结算：立即回收迟到连接，吞掉未消费的结果避免副作用外溢
        void Promise.resolve(onLateResolve?.(value)).catch((error) =>
          console.error('[mq] 迟到连接关闭失败:', safeString(error) ?? '未知原因')
        );
        return undefined as T;
      }
      return value;
    } catch (error) {
      if (timedOut) return undefined as T;
      throw error;
    }
  })();
  return Promise.race([
    task,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new IpcError('timeout', fallbackError));
      }, MQ_OP_TIMEOUT_MS);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 连接断开（服务端关闭/心跳超时）：从池中移除并推送渲染层刷新「已连接」状态，杜绝假活 */
export function handleMqClosed(id: string, name?: string): void {
  connections.delete(id);
  ownerRegistry.forget(id);
  connectionKinds.delete(id);
  // 广播到所有窗口：此前只发聚焦窗口，第二个窗口的「已连接」状态会静默失效
  broadcastToAll(IpcChannels.MQ_EVENT, {
    connectionId: id,
    type: 'closed',
    time: Date.now()
  } satisfies MqEvent);
  // 连接池变化另发一条（渲染层据此镜像在线集合，不必自行推断 closed 事件的归属）
  broadcastMqConnectedIds();
  console.error(`[mq] 连接已断开（${name ?? id}），已从连接池移除`);
}

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（MQ_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 用户点击下载驱动：从官方 npm 源安装驱动包（Pulsar 官方无纯 JS 驱动，专门提示） */
export async function ensureMqDriver(kind: MqKind): Promise<{ ok: boolean; error?: string }> {
  // 白名单校验：未知 kind 直接拒绝（Object.hasOwn 排除 Object.prototype 上的 toString 等属性）
  if (typeof kind !== 'string' || !Object.hasOwn(MQ_DRIVERS, kind)) {
    return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
  }
  if (kind === 'pulsar') {
    return {
      ok: false,
      error: 'Apache Pulsar 暂无可用纯 JS 驱动（官方为 C++ 原生绑定），开发中。'
    };
  }
  return ensureDriver(MQ_DRIVERS[kind]);
}

/** 已安装驱动状态（供表单展示） */
export function listMqDrivers(): Array<{ kind: MqKind; installed: boolean }> {
  // 类型清单单一来源：MQ_KINDS（此前手写五元素数组，新增 MQ 类型时容易漏改导致表单缺项）
  const specs = MQ_DRIVERS as Partial<Record<MqKind, DriverSpec>>;
  return MQ_KINDS.map(({ kind }) => {
    // 无官方纯 JS 驱动的类型（Pulsar）不在 MQ_DRIVERS 中登记 → 恒为未安装
    const spec = specs[kind];
    return { kind, installed: spec ? isDriverInstalled(spec) : false };
  });
}

/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
export function loadMqDriver(kind: MqKind): unknown {
  if (kind === 'pulsar') {
    throw new Error('Apache Pulsar 暂无可用纯 JS 驱动（官方为 C++ 原生绑定）');
  }
  return loadDriverModule(MQ_DRIVERS[kind]);
}

export function safeString(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  // Error 取 message 而非 String(v)：String 会带上「Error:」/「IpcError:」等内部类名，
  // 经 friendlyMqError 兜底直接进用户可见文案（泄漏实现细节，且类名会随重构变化）
  return v instanceof Error ? v.message : String(v);
}

/**
 * 底层错误 → 人性化提示：映射为可操作的中文说明；未匹配的兜底保留原始信息。
 * kind 可选：用于生成类型特有的引导提示（如 Kafka 的 SASL/PLAIN）。
 * phase 可选：错误发生的阶段——connect=建连（默认），operate=连接后的操作；
 * 超时类错误按阶段区分文案，避免「操作超时」被误导为「主机不可达」。
 */
export function friendlyMqError(
  error: unknown,
  kind?: MqKind,
  phase: 'connect' | 'operate' = 'connect'
): string {
  const raw = safeString(error) ?? '';
  const msg = raw.toLowerCase();
  // 网络层错误（所有 MQ 类型通用）
  if (msg.includes('econnrefused') || msg.includes('connection refused')) {
    return '连接被拒绝：请确认主机地址与端口填写正确、服务已启动，且防火墙未拦截该端口';
  }
  if (msg.includes('etimedout') || msg.includes('timeout') || msg.includes('timed out')) {
    // 按阶段区分：连接超时指向网络/主机问题；操作超时指向连接半死/单次操作未完成
    return phase === 'operate'
      ? '操作超时：请求未在限定时间内完成，连接可能已断开或网络不稳定，请重试或重新连接'
      : '连接超时（主机不可达或网络不通）：请检查网络连接与防火墙设置';
  }
  if (msg.includes('enotfound') || msg.includes('getaddrinfo') || msg.includes('eai_again')) {
    return '无法解析主机名：请检查主机地址是否填写正确';
  }
  if (msg.includes('ehostunreach') || msg.includes('enetunreach') || msg.includes('enetdown')) {
    return '主机不可达：请检查网络连接与防火墙设置';
  }
  // 认证 / 权限错误（RabbitMQ ACCESS_REFUSED 等）
  if (
    msg.includes('access refused') ||
    msg.includes('login was refused') ||
    msg.includes('authentication') ||
    msg.includes('not authorized') ||
    (msg.includes('403') && msg.includes('access'))
  ) {
    // Kafka 的 SASL/PLAIN 认证与其余 MQ 不同；留空 = PLAINTEXT 无认证，填写后启用 SASL
    const hint =
      kind === 'kafka'
        ? 'Kafka 留空为无认证（PLAINTEXT），填写后启用 SASL/PLAIN 认证'
        : 'RabbitMQ 默认账号 guest / 密码 guest；ActiveMQ 默认 artemis/artemis';
    return `认证失败：用户名或密码不正确（${hint}）`;
  }
  // ── gRPC 协议错误（仅 RocketMQ：状态码出现在消息文本中，通用匹配词如 permission denied /
  // not exist 会误伤其他 MQ 类型的错误，必须按 kind 限定）──
  if (kind === 'rocketmq') {
    // DEADLINE_EXCEEDED：客户端 requestTimeout（3s）先于服务端应答到期（驱动消息文本不含
    // "timeout" 字样，通用超时匹配接不住，须单独映射）
    if (msg.includes('deadline exceeded') || msg.includes('deadline_exceeded')) {
      return '请求超时（DEADLINE_EXCEEDED）：proxy 应答慢或网络不稳定，请稍后重试；反复出现请检查网络与集群负载';
    }
    // UNAUTHENTICATED(16) / PERMISSION_DENIED(7)：ACL 凭据缺失或错误
    // （grpc-js 错误文本是「7 PERMISSION_DENIED: …」下划线形式，也可能带空格形式，两者都接）
    if (
      msg.includes('unauthenticated') ||
      msg.includes('permission denied') ||
      msg.includes('permission_denied')
    ) {
      return '认证失败或无权限：请核对 AccessKey / AccessSecret，并确认该账号对目标主题与消费组有授权';
    }
    // UNIMPLEMENTED(12)：连到了非 gRPC 端口（典型：4.x NameServer 9876 / broker 10911）
    if (msg.includes('unimplemented')) {
      return '服务端不支持该请求（UNIMPLEMENTED）：官方 Node 客户端仅支持 RocketMQ 5.x proxy 的 gRPC 端口（默认 8081），请确认端口不是 4.x 的 NameServer（9876）或 broker 监听端口';
    }
    // UNAVAILABLE(14)：proxy 不可达 / TLS 端口连了明文客户端（或反之）/ 连到了不支持 gRPC 的端口
    // ——实测连 4.x NameServer（9876）这种纯 remoting 端口时 HTTP/2 握手即失败，报的也是 UNAVAILABLE
    if (msg.includes('unavailable')) {
      return '服务不可达（UNAVAILABLE）：请确认主机与 gRPC 端口正确（5.x proxy 默认 8081）、proxy 已启动；若 proxy 启用了 TLS 请勾选 SSL；填 4.x NameServer 端口（9876）也会报此错';
    }
    // 定时消息被主题类型拒绝（client 侧校验：主题 acceptMessageTypes 不含 DELAY）
    if (msg.includes('accept message types') || msg.includes('messagetype')) {
      return '主题不支持定时消息：发送延迟消息要求主题为 DELAY 类型（mqadmin updateTopic 加 -a +message.type=DELAY，或在控制台创建主题时选择定时/延时类型）；普通消息不受影响';
    }
    // 消费组不存在（实测 5.5.0：autoCreateSubscriptionGroup 对 gRPC 客户端无效）
    if (msg.includes('group not found') || msg.includes('subscription group')) {
      return '消费组不存在：RocketMQ gRPC 客户端无法自动创建消费组，请先用 mqadmin updateSubGroup 或控制台预建后再拉取';
    }
    // 主题不存在（proxy 返回 TOPIC_NOT_EXIST / no route）
    if (msg.includes('topic not exist') || msg.includes('no route') || msg.includes('not exist')) {
      return '主题不存在或路由不可用：请确认主题名与所在集群正确（主题需已在 broker 侧创建）';
    }
  }
  // 协议级错误（RabbitMQ）
  if (msg.includes('precondition-failed') || msg.includes('precondition failed')) {
    return '操作与队列/交换机现有配置冲突（406）：多为重复声明时参数不一致，请检查名称与属性';
  }
  if (msg.includes('vhost') && (msg.includes('not found') || msg.includes('no access'))) {
    return 'VHost 不存在或无权访问：请检查连接配置中的 VHost（RabbitMQ 默认 /）';
  }
  if (
    msg.includes('channel closed') ||
    msg.includes('socket closed') ||
    msg.includes('connection closed') ||
    msg.includes('connection is closed')
  ) {
    return '连接已断开：服务端关闭了连接，请重新连接';
  }
  // 未匹配：保留原始信息兜底（比空提示更有排查价值）
  return raw || '操作失败';
}

/** 凭据解密：实现在 src/main/ipc/secret.ts（与 db / ssh 共用，含密文长度上限）；此处转发以保持既有导入路径 */
export { resolveSecret } from '../../secret';

/** 订阅等待新消息的窗口：必须小于 withMqTimeout 的 10s 兜底，让「无新消息」由内部超时收尾。
 *  空队列时等待此窗口即返回空；收到消息后由 TAIL_QUIET_WINDOW_MS 提前收尾，不必攒满 count */
export const TAIL_TIMEOUT_MS = 3_000;

/** 收到消息后的静默窗口：消息少于 count 时，窗口内无新消息即提前返回，
 *  避免「队列只有几条消息却干等满 TAIL_TIMEOUT_MS」（ActiveMQ/Kafka 订阅式拉取通用） */
export const TAIL_QUIET_WINDOW_MS = 600;

/** tail 累计字节上限：对齐 HTTP 响应体 10MB，防 500 条大消息逐条拼接撑爆主进程 */
export const TAIL_MAX_BYTES = 10 * 1024 * 1024;

/**
 * 单条消息计入 tail 上限的 UTF-8 字节数（消息体 + 键 + id + 全部头键值）。
 * @param message 单条 MQ 消息
 * @returns 估算的 UTF-8 字节数
 */
export function tailMessageBytes(message: MqMessage): number {
  let bytes =
    Buffer.byteLength(message.body, 'utf8') +
    Buffer.byteLength(message.key ?? '', 'utf8') +
    Buffer.byteLength(message.id ?? '', 'utf8');
  if (message.headers) {
    for (const [k, v] of Object.entries(message.headers)) {
      bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
    }
  }
  return bytes;
}

/**
 * tail 累计字节计量器：超限即停止继续拼接消息，并标记 truncated。
 * @param maxBytes 累计字节上限（默认 TAIL_MAX_BYTES）
 * @returns 带 push / truncated / bytes 的计量器
 */
export function createTailByteBudget(maxBytes = TAIL_MAX_BYTES): {
  push: (message: MqMessage) => boolean;
  readonly truncated: boolean;
  readonly bytes: number;
} {
  let bytes = 0;
  let truncated = false;
  return {
    push(message: MqMessage): boolean {
      const size = tailMessageBytes(message);
      if (bytes + size > maxBytes) {
        truncated = true;
        return false;
      }
      bytes += size;
      return true;
    },
    get truncated(): boolean {
      return truncated;
    },
    get bytes(): number {
      return bytes;
    }
  };
}
