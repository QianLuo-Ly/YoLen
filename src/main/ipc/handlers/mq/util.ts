import { type WebContents } from 'electron';
import { IpcError } from '@shared/ipcError';
import { MQ_DRIVERS, type DriverSpec } from '../../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../../drivers/install';
import { loadDriverModule } from '../../../drivers/loader';
import { broadcastToAll } from '../../lifecycle';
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
  /** 发送消息 */
  publish(
    destination: string,
    body: string,
    headers?: Record<string, string>,
    key?: string,
    /** 目标类型（RabbitMQ 区分交换机/队列；ActiveMQ 区分 topic（MULTICAST 队列）；Kafka topic） */
    destType?: 'queue' | 'topic' | 'exchange',
    /** 持久化消息（deliveryMode=2，broker 重启后保留；仅 RabbitMQ 生效，其余类型忽略） */
    persist?: boolean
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
}

/** 活跃连接池：id → 连接（主进程常驻，按配置 id 管理） */
export const connections = new Map<string, MqDriver>();

/**
 * 连接归属：连接 id → 发起该连接的渲染上下文。
 * MqDriver 是驱动层契约（rabbit/kafka/activemq 各自实现），不适合塞入 owner 字段，
 * 故用并列映射维护，与 connections 同生命周期。用途：渲染上下文失效时按归属回收。
 */
const connectionOwners = new Map<string, WebContents>();

/** 登记连接归属（建连成功时调用） */
export function bindConnectionOwner(id: string, owner: WebContents | undefined): void {
  if (owner) connectionOwners.set(id, owner);
  else connectionOwners.delete(id);
}

/** 该渲染上下文发起且仍在线的连接 id */
export function connectionIdsOwnedBy(owner: WebContents): string[] {
  const ids: string[] = [];
  for (const [id, entryOwner] of connectionOwners) {
    if (entryOwner === owner) ids.push(id);
  }
  return ids;
}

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

/** 连接断开（服务端关闭/心跳超时）：从池中移除并推送渲染层刷新「已连接」状态，杜绝假活 */
export function handleMqClosed(id: string, name?: string): void {
  connections.delete(id);
  connectionOwners.delete(id);
  // 广播到所有窗口：此前只发聚焦窗口，第二个窗口的「已连接」状态会静默失效
  broadcastToAll(IpcChannels.MQ_EVENT, {
    connectionId: id,
    type: 'closed',
    time: Date.now()
  } satisfies MqEvent);
  console.error(`[mq] 连接已断开（${name ?? id}），已从连接池移除`);
}

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（MQ_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 用户点击下载驱动：从官方 npm 源安装驱动包（RocketMQ / Pulsar 官方无纯 JS 驱动，专门提示） */
export async function ensureMqDriver(kind: MqKind): Promise<{ ok: boolean; error?: string }> {
  // 白名单校验：未知 kind 直接拒绝（MQ_DRIVERS 无该 key 时 ensureDriver(undefined) 会抛 TypeError）
  if (!(kind in MQ_DRIVERS)) return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
  if (kind === 'rocketmq') {
    return { ok: false, error: 'RocketMQ 暂无可用纯 JS 驱动（官方为 C++ 原生绑定），开发中。' };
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
    // 无官方纯 JS 驱动的类型（RocketMQ / Pulsar）不在 MQ_DRIVERS 中登记 → 恒为未安装
    const spec = specs[kind];
    return { kind, installed: spec ? isDriverInstalled(spec) : false };
  });
}

/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
export function loadMqDriver(kind: MqKind): unknown {
  if (kind === 'rocketmq') {
    throw new Error('RocketMQ 暂无可用纯 JS 驱动（官方为 C++ 原生绑定）');
  }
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
