import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import { MQ_DRIVERS } from '../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../drivers/install';
import { clearDriverCache, loadDriverModule } from '../../drivers/loader';
import { ENC_PREFIX } from '@shared/utils';
import {
  IpcChannels,
  type MqBinding,
  type MqConnectResult,
  type MqConnectionConfig,
  type MqDeleteResult,
  type MqDestination,
  type MqEvent,
  type MqExchangeType,
  type MqKind,
  type MqMessage,
  type MqPublishResult,
  type MqTailResult
} from '@shared/types';
import type * as Amqp from 'amqplib';
import type * as Kafkajs from 'kafkajs';

/** stompit 最小类型（无官方类型包，结构类型足够；纯 TCP STOMP，兼容 ActiveMQ Classic 与 Artemis） */
interface StompitMessage extends NodeJS.ReadableStream {
  headers?: Record<string, string>;
  ack(): void;
}
interface StompitClient {
  subscribe(
    headers: { destination: string; ack?: string },
    callback: (err: Error | null, message: StompitMessage) => void
  ): { unsubscribe(): void };
  send(frame: { destination: string; headers?: Record<string, string> }, body?: string): void;
  disconnect(callback?: (err: Error | null) => void): void;
}
interface StompitModule {
  connect(
    options: {
      host: string;
      port: number;
      connectHeaders: Record<string, string>;
      ssl?: unknown;
      /** 连接/握手超时（stompit 默认无超时，网络黑洞会永久挂起） */
      connectTimeout?: number;
    },
    callback: (err: Error | null, client?: StompitClient) => void
  ): void;
}

/**
 * 消息队列连接驱动（统一契约，主进程常驻）。
 * 驱动只维护下载链接：用户点击「下载驱动」后从下载源拉取单文件到 userData/drivers，
 * 运行时不做本地兜底复制。
 */
interface MqDriver {
  close(): Promise<void>;
  /** 列队列/主题/交换机（含降级提示） */
  listDestinations(): Promise<{ destinations: MqDestination[]; error?: string }>;
  /** 拉取最近 N 条消息（ActiveMQ 为订阅等待新消息） */
  tail(destination: string, count: number): Promise<MqMessage[]>;
  /** 发送消息 */
  publish(
    destination: string,
    body: string,
    headers?: Record<string, string>,
    key?: string,
    /** 目标类型（RabbitMQ 区分交换机/队列；Kafka topic、STOMP 忽略） */
    destType?: 'queue' | 'exchange',
    /** 持久化消息（deliveryMode=2，broker 重启后保留；仅 RabbitMQ 生效，其余类型忽略） */
    persist?: boolean
  ): Promise<void>;
  /** 清空队列消息（purge；仅 RabbitMQ 实现，其余类型提示不支持） */
  purge?: (destination: string) => Promise<void>;
  /** 删除单条消息（内容匹配，滚动遍历；仅 RabbitMQ 实现，其余类型提示不支持） */
  deleteMessage?: (destination: string, body: string) => Promise<boolean>;
  /** 交换机绑定管理（仅 RabbitMQ 实现，其余类型提示不支持） */
  listBindings?: (exchange: string) => Promise<MqBinding[]>;
  bindQueue?: (exchange: string, queue: string, routingKey: string) => Promise<void>;
  unbindQueue?: (exchange: string, queue: string, routingKey: string) => Promise<void>;
  /** 创建队列（仅 RabbitMQ 实现，其余类型提示不支持） */
  createQueue?: (
    name: string,
    opts?: { durable?: boolean; args?: Record<string, unknown> }
  ) => Promise<void>;
  /** 删除队列（仅 RabbitMQ 实现，其余类型提示不支持） */
  deleteQueue?: (name: string) => Promise<void>;
  /** 创建交换机（仅 RabbitMQ 实现，其余类型提示不支持） */
  createExchange?: (
    name: string,
    type: MqExchangeType,
    opts?: { durable?: boolean }
  ) => Promise<void>;
  /** 删除交换机（仅 RabbitMQ 实现，其余类型提示不支持） */
  deleteExchange?: (name: string) => Promise<void>;
}

/** 活跃连接池：id → 连接（主进程常驻，按配置 id 管理） */
const connections = new Map<string, MqDriver>();

/** 单次 MQ 操作超时：连接半死/心跳超时等异常态下驱动调用可能永不返回，超时兜底保证渲染层必得反馈 */
const MQ_OP_TIMEOUT_MS = 10_000;

/**
 * 驱动操作超时包装：连接半死时 amqplib createChannel / Management API 等调用可能永不返回，
 * 统一超时兜底保证渲染层点击必有反馈（不会「无反应」）。
 * 注意：内部等待（如 Kafka/ActiveMQ tail 的订阅窗口）必须小于本超时，避免先触发兜底。
 */
function withMqTimeout<T>(run: () => Promise<T>, fallbackError: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return Promise.race([
    run(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(fallbackError)), MQ_OP_TIMEOUT_MS);
    })
  ]).finally(() => {
    // 竞速已完成：清理定时器，避免高频操作下事件循环堆积滞留定时器
    if (timer) clearTimeout(timer);
  });
}

/** 连接断开（服务端关闭/心跳超时）：从池中移除并推送渲染层刷新「已连接」状态，杜绝假活 */
function handleMqClosed(id: string, name?: string): void {
  connections.delete(id);
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.MQ_EVENT, {
      connectionId: id,
      type: 'closed',
      time: Date.now()
    } satisfies MqEvent);
  }
  console.error(`[mq] 连接已断开（${name ?? id}），已从连接池移除`);
}

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（MQ_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 用户点击下载驱动：从官方 npm 源安装驱动包（RocketMQ 官方无纯 JS 驱动，专门提示） */
async function ensureMqDriver(kind: MqKind): Promise<{ ok: boolean; error?: string }> {
  // 白名单校验：未知 kind 直接拒绝（MQ_DRIVERS 无该 key 时 ensureDriver(undefined) 会抛 TypeError）
  if (!(kind in MQ_DRIVERS)) return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
  if (kind === 'rocketmq') {
    return { ok: false, error: 'RocketMQ 暂无可用纯 JS 驱动（官方为 C++ 原生绑定），开发中。' };
  }
  return ensureDriver(MQ_DRIVERS[kind]);
}

/** 已安装驱动状态（供表单展示） */
function listMqDrivers(): Array<{ kind: MqKind; installed: boolean }> {
  return (['rabbitmq', 'kafka', 'activemq', 'rocketmq'] as MqKind[]).map((kind) => ({
    kind,
    installed: kind === 'rocketmq' ? false : isDriverInstalled(MQ_DRIVERS[kind])
  }));
}

/** 加载驱动模块（未安装时抛出提示）；缓存 key 含 entry，避免入口变更后取到旧模块 */
/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
function loadMqDriver(kind: MqKind): unknown {
  if (kind === 'rocketmq') {
    throw new Error('RocketMQ 暂无可用纯 JS 驱动（官方为 C++ 原生绑定）');
  }
  return loadDriverModule(MQ_DRIVERS[kind]);
}

/** 消息体展示格式自动探测 */
function detectFormat(body: string): 'json' | 'text' {
  const t = body.trim();
  return t.startsWith('{') || t.startsWith('[') ? 'json' : 'text';
}

function safeString(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  return String(v);
}

/** 解析凭据：加密存储的值（enc: 前缀）在主进程内解密，渲染层不接触明文 */
function resolveSecret(value: string): string {
  if (value.startsWith(ENC_PREFIX)) {
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      throw new Error('凭据解密失败（系统密钥已变更？），请重新保存连接密码');
    }
  }
  return value;
}

// ── RabbitMQ Management API 辅助 ─────────────────────────────────────

/** Management API 请求超时：fetch 默认无超时，连接半死时可能永久挂起，超时兜底保证必有反馈 */
const MGMT_TIMEOUT_MS = 8_000;
/** 交换机种类白名单（Management API 校验，拒绝未知类型） */
const EXCHANGE_TYPES: readonly MqExchangeType[] = ['direct', 'fanout', 'topic', 'headers'];
/** 队列/交换机名称长度上限（RabbitMQ 命名约束） */
const DEST_NAME_MAX = 255;

/** 名称校验：非空 + 长度上限，空名会匹配 vhost 根路径造成误操作 */
function validateDestName(name: string): string | null {
  const n = name.trim();
  if (!n) return '名称不能为空';
  if (n.length > DEST_NAME_MAX) return `名称长度不能超过 ${DEST_NAME_MAX} 个字符`;
  return null;
}

/** 交换机种类校验：返回规范化值或错误信息（白名单外拒绝，防管理 API 误用） */
function validateExchangeType(type: string): { type?: MqExchangeType; error?: string } {
  if (!EXCHANGE_TYPES.includes(type as MqExchangeType)) {
    return { error: `不支持的交换机类型: ${type}（可选 ${EXCHANGE_TYPES.join('/')}）` };
  }
  return { type: type as MqExchangeType };
}

/** 绑定参数校验：交换机名/队列名/路由键均为 AMQP shortstr（≤255 字节），超长直接拒绝，避免提交后被服务端 4xx */
function validateBindingParams(exchange: string, queue: string, routingKey: string): string | null {
  const labels: Array<[string, string]> = [
    ['交换机名称', exchange],
    ['队列名称', queue],
    ['路由键', routingKey]
  ];
  for (const [label, value] of labels) {
    if (value.length > DEST_NAME_MAX) return `${label}长度不能超过 ${DEST_NAME_MAX} 个字符`;
  }
  return null;
}

/** Management API 请求（带超时兜底 + Basic 认证），超时/网络错误统一抛错 */
async function fetchMgmt(url: string, auth: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MGMT_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      headers: { Authorization: `Basic ${auth}`, ...(init?.headers ?? {}) },
      signal: controller.signal
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error('Management API 请求超时', { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ── RabbitMQ（amqplib） ──────────────────────────────────────────────

/**
 * 安全关闭 channel：连接断开时 channel 可能已被服务器关闭，此时 close() 会抛
 * “IllegalOperationError: Channel closed”并掩盖真实错误，改用 destroy 兜底不抛错。
 */
async function closeChannel(ch: {
  close: () => Promise<void>;
  destroy?: () => void;
}): Promise<void> {
  try {
    await ch.close();
  } catch {
    try {
      ch.destroy?.();
    } catch {
      // 已彻底关闭，忽略
    }
  }
}

async function connectRabbit(cfg: MqConnectionConfig, onClose?: () => void): Promise<MqDriver> {
  const amqp = loadMqDriver('rabbitmq') as typeof Amqp;
  // 密码可能为 enc: 密文（渲染层加密存储），主进程内解密
  const password = resolveSecret(cfg.password || '');
  const tls = cfg.ssl === true;
  const connectOpts = {
    protocol: (tls ? 'amqps' : 'amqp') as 'amqp' | 'amqps',
    hostname: cfg.host,
    port: cfg.port,
    username: cfg.user || 'guest',
    password: password || 'guest',
    vhost: cfg.vhost || '/',
    // 连接/握手超时：网络黑洞时 amqplib 自身兜底断开，避免 withMqTimeout 超时后
    // 后台连接仍挂起直至建立成功却未入池（泄漏）
    timeout: MQ_OP_TIMEOUT_MS
  };
  /** 当前连接：断开后自动重连并替换引用，操作侧每次取最新 */
  let conn = await amqp.connect(connectOpts);
  /** 主动关闭标志：disconnectMq 调 close() 后不再自动重连 */
  let userClosed = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  /** 当前连接是否已死（自动重连失败后标记，避免重复 onClose 通知） */
  let dead = false;

  const log = (msg: string): void =>
    console.error(`[mq] RabbitMQ ${msg}（${cfg.name ?? cfg.host}）`);
  /** 给连接挂监听：error 防 uncaughtException（半死态挂起），close 自动重连（连接不“脆弱”） */
  const wire = (c: Amqp.ChannelModel): void => {
    c.on('error', (err: Error) => {
      log(`连接错误: ${err?.message ?? err}`);
    });
    c.on('close', () => {
      if (userClosed) return;
      if (dead) return;
      log('连接已断开，2 秒后自动重连');
      if (reconnectTimer) clearTimeout(reconnectTimer);
      // 延迟重连：避开服务端刚断开瞬间（如重启中），且防 close 风暴
      reconnectTimer = setTimeout(() => {
        void (async () => {
          try {
            const next = await amqp.connect(connectOpts);
            wire(next);
            conn = next;
            log('自动重连成功');
          } catch (err) {
            dead = true;
            log(`自动重连失败（${safeString(err) ?? '未知原因'}），请手动重连`);
            onClose?.();
          }
        })();
      }, 2000);
    });
  };
  wire(conn);
  // 管理端口约定：amqp 非 5672 时 = amqp + 10000；默认 5672 → 15672（TLS: 5671 → 15671）
  const mgmtPort = cfg.port === 5672 ? 15672 : cfg.port + 10000;
  // TLS 时 Management API 走 https（管理插件默认 TLS 端口 15671），避免 Basic 认证明文传输
  const mgmtProto = tls ? 'https' : 'http';
  const auth = Buffer.from(`${cfg.user || 'guest'}:${password || 'guest'}`).toString('base64');

  return {
    async close() {
      userClosed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        await conn.close();
      } catch {
        // 连接已断开，忽略
      }
    },
    async listDestinations() {
      try {
        const [queuesRes, exRes] = await Promise.all([
          fetchMgmt(
            `${mgmtProto}://${cfg.host}:${mgmtPort}/api/queues?columns=name,messages,consumers,arguments`,
            auth
          ),
          fetchMgmt(`${mgmtProto}://${cfg.host}:${mgmtPort}/api/exchanges?columns=name,type`, auth)
        ]);
        if (!queuesRes.ok || !exRes.ok) {
          return {
            destinations: [],
            error: `Management API 访问失败（HTTP ${queuesRes.status}）：请确认已启用 Management 插件并开放 ${mgmtPort} 端口`
          };
        }
        const queues = (await queuesRes.json()) as Array<{
          name: string;
          messages: number;
          consumers: number;
          arguments?: Record<string, unknown>;
        }>;
        const exchanges = (await exRes.json()) as Array<{ name: string; type: string }>;
        return {
          destinations: [
            ...queues.map((q) => ({
              name: q.name,
              type: 'queue' as const,
              messageCount: q.messages,
              consumerCount: q.consumers,
              // 死信配置：x-dead-letter-exchange / x-dead-letter-routing-key（无死信时不展示）
              dlq:
                typeof q.arguments?.['x-dead-letter-exchange'] === 'string'
                  ? (q.arguments['x-dead-letter-exchange'] as string)
                  : undefined,
              dlqRoutingKey:
                typeof q.arguments?.['x-dead-letter-routing-key'] === 'string'
                  ? (q.arguments['x-dead-letter-routing-key'] as string)
                  : undefined
            })),
            // 排除默认交换机 ""（无需展示）
            ...exchanges
              .filter((e) => e.name !== '')
              .map((e) => ({
                name: e.name,
                type: 'exchange' as const,
                exchangeType: e.type
              }))
          ]
        };
      } catch (error) {
        return {
          destinations: [],
          error: `无法读取队列列表（${safeString(error) ?? '网络错误'}）：请确认 Management 插件已启用且端口 ${mgmtPort} 可达`
        };
      }
    },
    async tail(destination, count) {
      // RabbitMQ 内置交换机（amq.* 保留前缀）不是队列：声明会触发 403（ACCESS-REFUSED）
      // 并关闭 channel/连接，直接友好拒绝，避免“拉取即断连”
      if (destination.startsWith('amq.')) {
        throw new Error('amq.* 是 RabbitMQ 内置交换机，不能拉取消息；请选择队列');
      }
      const ch = await conn.createChannel();
      try {
        // passive 声明（checkQueue）：只确认队列存在，不声明 durable 等属性。
        // assertQueue 会对已存在的 durable 队列报 406 PRECONDITION_FAILED 并关闭 channel，
        // checkQueue 兼容任意属性配置的既有队列（刚创建的 durable 队列也能拉取）
        try {
          await ch.checkQueue(destination);
        } catch (error) {
          throw new Error(`队列不存在或无权访问（${safeString(error) ?? '未知错误'}）`, {
            cause: error
          });
        }
        const messages: MqMessage[] = [];
        const pending: Amqp.GetMessage[] = [];
        for (let i = 0; i < count; i++) {
          // noAck: false：拉取后不确认，用于把消息放回队列（预览语义，不消费）
          const msg = await ch.get(destination, { noAck: false });
          if (!msg) break;
          pending.push(msg);
          const body = msg.content.toString('utf8');
          const props = msg.properties ?? {};
          messages.push({
            id: safeString(props.messageId),
            body,
            format: detectFormat(body),
            // 消息键：RabbitMQ 语义为路由键（basic.get 返回的 fields.routingKey），
            // 而非 correlationId（那是业务关联 id，不是路由键）
            key: safeString(msg.fields?.routingKey),
            timestamp: typeof props.timestamp === 'number' ? props.timestamp * 1000 : undefined,
            headers: (props.headers as Record<string, string> | undefined) ?? undefined
          });
        }
        if (pending.length > 0) {
          // 预览语义：nack + requeue（multiple）把已取出的消息批量放回队列；
          // RabbitMQ requeue 不保证严格原顺序（可能重排/置前），预览场景可接受，
          // 消息不被消费，可反复拉取查看
          await ch.nack(pending[pending.length - 1]!, true, true);
        }
        return messages;
      } finally {
        await closeChannel(ch);
      }
    },
    async purge(destination) {
      // 清空队列消息（purge）：无消费者场景下预览消息会堆积，提供手动清理入口
      const ch = await conn.createChannel();
      try {
        await ch.purgeQueue(destination);
      } finally {
        await closeChannel(ch);
      }
    },
    async deleteMessage(destination, body) {
      // 删除单条消息：RabbitMQ 消息无位置 ID，只能滚动遍历（get 队首 → 目标 ack 删除，
      // 非目标重新发布到队尾保持内容），遍历一轮后仍未匹配则返回 false
      const ch = await conn.createChannel();
      try {
        // passive 声明（checkQueue）：同 tail，兼容 durable 队列，避免 assertQueue 406
        let messageCount: number;
        try {
          ({ messageCount } = await ch.checkQueue(destination));
        } catch (error) {
          throw new Error(`队列不存在或无权访问（${safeString(error) ?? '未知错误'}）`, {
            cause: error
          });
        }
        if (messageCount === 0) return false;
        // 遍历上限：一轮即可覆盖全部初始消息，留少量容错并防止大队列卡死
        const limit = Math.min(messageCount + 5, 500);
        for (let i = 0; i < limit; i++) {
          const msg = await ch.get(destination, { noAck: false });
          if (!msg) break;
          if (msg.content.toString('utf8') === body) {
            await ch.ack(msg); // 确认删除目标消息
            return true;
          }
          // 非目标：重新发布到队尾（保留内容）后确认原消息，继续滚动
          await ch.sendToQueue(destination, msg.content, msg.properties ?? {});
          await ch.ack(msg);
        }
        return false;
      } finally {
        await closeChannel(ch);
      }
    },
    // ── 交换机绑定管理（Management API） ───────────────────────────────
    // 绑定是 vhost 级配置，用管理 API 读写；amqplib 的 bindQueue 需在 channel 上声明，管理 API 更直观
    async listBindings(exchange) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/bindings/${vhostEnc}`,
        auth
      );
      if (!res.ok)
        throw new Error(`无法读取绑定列表（HTTP ${res.status}）：请确认 Management 插件可用`);
      const all = (await res.json()) as Array<{
        source: string;
        destination: string;
        destination_type: string;
        routing_key: string;
      }>;
      return all
        .filter((b) => b.source === exchange && b.destination_type === 'queue')
        .map((b) => ({ exchange, queue: b.destination, routingKey: b.routing_key }));
    },
    async bindQueue(exchange, queue, routingKey) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/bindings/${vhostEnc}/e/${encodeURIComponent(exchange)}/q/${encodeURIComponent(queue)}`,
        auth,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ routing_key: routingKey })
        }
      );
      if (res.status !== 201 && !res.ok) {
        throw new Error(`绑定失败（HTTP ${res.status}）：请确认队列存在且 Management 插件可用`);
      }
    },
    async unbindQueue(exchange, queue, routingKey) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      // Management API 的 properties_key 编码：空路由键（fanout 绑定）用 ~ 表示，
      // 直接用空字符串会 404 找不到绑定
      const props = encodeURIComponent(routingKey || '~');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/bindings/${vhostEnc}/e/${encodeURIComponent(exchange)}/q/${encodeURIComponent(queue)}/${props}`,
        auth,
        { method: 'DELETE' }
      );
      if (res.status !== 204 && !res.ok) {
        throw new Error(`解除绑定失败（HTTP ${res.status}）：请确认绑定存在`);
      }
    },

    // ── 队列 / 交换机生命周期管理（Management API） ─────────────────────
    async createQueue(name, opts) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/queues/${vhostEnc}/${encodeURIComponent(name)}`,
        auth,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // durable + 扩展参数（arguments 支持 x-message-ttl / x-dead-letter-* 等高级配置）
          body: JSON.stringify({
            durable: opts?.durable === true,
            ...(opts?.args ? { arguments: opts.args } : {})
          })
        }
      );
      if (!res.ok) {
        throw new Error(
          `创建队列失败（HTTP ${res.status}）：请确认有权限且名称未被占用（${name}）`
        );
      }
    },
    async deleteQueue(name) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/queues/${vhostEnc}/${encodeURIComponent(name)}`,
        auth,
        { method: 'DELETE' }
      );
      if (res.status !== 204 && !res.ok) {
        // 409 = 队列有消费者正在使用，删除会被拒绝
        throw new Error(`删除队列失败（HTTP ${res.status}）：队列不存在，或有消费者正在使用`);
      }
    },
    async createExchange(name, type, opts) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/exchanges/${vhostEnc}/${encodeURIComponent(name)}`,
        auth,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type, durable: opts?.durable === true })
        }
      );
      if (!res.ok) {
        throw new Error(
          `创建交换机失败（HTTP ${res.status}）：请确认有权限且名称未被占用（${name}）`
        );
      }
    },
    async deleteExchange(name) {
      const vhostEnc = encodeURIComponent(cfg.vhost || '/');
      const res = await fetchMgmt(
        `${mgmtProto}://${cfg.host}:${mgmtPort}/api/exchanges/${vhostEnc}/${encodeURIComponent(name)}`,
        auth,
        { method: 'DELETE' }
      );
      if (res.status !== 204 && !res.ok) {
        throw new Error(`删除交换机失败（HTTP ${res.status}）：交换机不存在，或仍有队列绑定`);
      }
    },
    async publish(destination, body, headers, key, destType, persist) {
      // amq.* 是 RabbitMQ 保留前缀（内置交换机）：未指定类型时自动按交换机处理，
      // 避免对保留前缀做队列声明触发 403（ACCESS-REFUSED）关闭 channel 并拖垮连接
      const effectiveType = destType ?? (destination.startsWith('amq.') ? 'exchange' : undefined);
      // 队列目标可能因「自动创建」重建 channel（见 else 分支），用可变引用
      let ch = await conn.createChannel();
      try {
        // 交换机目标：passive 检查 + publish 到 routingKey（key 缺省用 destination）；
        // 队列目标：passive 检查 + sendToQueue（不存在时自动创建，兼容旧行为）
        if (effectiveType === 'exchange') {
          // 内置交换机（amq.*）已存在且类型固定，直接 publish；
          // 用户自建交换机用 passive 检查（checkExchange）确认存在——assertExchange
          // 会对已存在的 fanout/direct 或 durable 交换机报 406 PRECONDITION_FAILED 关闭 channel
          if (!destination.startsWith('amq.')) {
            try {
              await ch.checkExchange(destination);
            } catch (error) {
              throw new Error(`交换机 ${destination} 不存在，无法发送`, { cause: error });
            }
          }
          // mandatory + return 检测：交换机无匹配绑定时 RabbitMQ 会静默丢弃消息，
          // 等待一个短窗口捕获 return 事件，明确告知“消息未被任何队列接收”
          const routingKey = key ?? '';
          const routed = await new Promise<boolean>((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout | null = null;
            // 统一结算：先到者生效（return 事件 / 短窗口 / 背压），清理定时器与监听器
            const settle = (routedOk: boolean): void => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              ch.removeListener('return', onReturn);
              resolve(routedOk);
            };
            const onReturn = (): void => settle(false);
            const finish = (): void => settle(true);
            ch.on('return', onReturn);
            // timestamp 写入消息属性：时间随消息持久化，重启后拉取仍可显示（秒级，与 AMQP 规范一致）
            // contentType 按内容自动标注（JSON → application/json，便于消费端识别）；
            // deliveryMode=2 持久化消息（配合 durable 队列，broker 重启后保留）
            const buffered = ch.publish(destination, routingKey, Buffer.from(body, 'utf8'), {
              correlationId: key,
              contentType: detectFormat(body) === 'json' ? 'application/json' : 'text/plain',
              deliveryMode: persist ? 2 : 1,
              headers: headers && Object.keys(headers).length > 0 ? headers : undefined,
              mandatory: true,
              timestamp: Math.floor(Date.now() / 1000)
            });
            if (!buffered) {
              // 本地背压（写入缓冲阻塞）不代表路由失败，按成功处理
              finish();
              return;
            }
            // return 事件异步到达：路由成功则不会触发，等待短窗口后判定成功
            timer = setTimeout(finish, 300);
          });
          if (!routed) {
            throw new Error(
              `消息未被任何队列接收：交换机 ${destination} 没有匹配路由键 ${routingKey || '(空)'} 的队列绑定，消息已被丢弃`
            );
          }
        } else {
          // 队列目标：优先 passive 确认存在（避免 assertQueue 对 durable 队列报 406 关闭 channel）；
          // 仅当队列不存在（404/NOT_FOUND，channel 被服务端关闭）时重建 channel 自动创建，
          // 保持「输入名称直接收发」语义；其余错误（权限/连接异常）带 cause 上抛
          try {
            await ch.checkQueue(destination);
          } catch (error) {
            const errText = safeString(error) ?? '';
            // 仅 amqplib 的 NOT_FOUND（404）视为「队列不存在」：错误消息必然含 NOT_FOUND 字样；
            // 不用 404 数字匹配，避免 vhost 名称包含 "404" 时误判
            if (!/NOT[-_]?FOUND/i.test(errText)) {
              throw new Error(`队列不可用（${errText}）`, { cause: error });
            }
            await closeChannel(ch);
            ch = await conn.createChannel();
            await ch.assertQueue(destination, { durable: false });
          }
          // timestamp 写入消息属性：时间随消息持久化，重启后拉取仍可显示（秒级，与 AMQP 规范一致）
          // contentType 按内容自动标注（JSON → application/json）；deliveryMode=2 持久化消息
          ch.sendToQueue(destination, Buffer.from(body, 'utf8'), {
            correlationId: key,
            contentType: detectFormat(body) === 'json' ? 'application/json' : 'text/plain',
            deliveryMode: persist ? 2 : 1,
            headers: headers && Object.keys(headers).length > 0 ? headers : undefined,
            timestamp: Math.floor(Date.now() / 1000)
          });
        }
      } finally {
        await closeChannel(ch);
      }
    }
  };
}

// ── Kafka（kafkajs） ─────────────────────────────────────────────────

/** 订阅等待新消息的窗口：必须小于 withMqTimeout 的 10s 兜底，让「无新消息」由内部超时收尾 */
const TAIL_TIMEOUT_MS = 8_000;

async function connectKafka(cfg: MqConnectionConfig): Promise<MqDriver> {
  const { Kafka } = loadMqDriver('kafka') as typeof Kafkajs;
  const kafka = new Kafka({
    clientId: 'yolen',
    brokers: [`${cfg.host}:${cfg.port}`],
    ...(cfg.user
      ? {
          sasl: {
            mechanism: 'plain' as const,
            username: cfg.user,
            password: resolveSecret(cfg.password || '')
          }
        }
      : {})
  });
  // 轻量校验：admin 可连接即视为连通
  const admin = kafka.admin();
  await admin.connect();
  await admin.disconnect();

  return {
    async close() {
      // kafkajs 连接为惰性，无需显式关闭
    },
    async listDestinations() {
      const a = kafka.admin();
      await a.connect();
      try {
        const topics = await a.listTopics();
        return { destinations: topics.map((t) => ({ name: t, type: 'topic' as const })) };
      } finally {
        await a.disconnect();
      }
    },
    async tail(topic, count) {
      const groupId = `yolen-tail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const consumer = kafka.consumer({ groupId });
      await consumer.connect();
      try {
        await consumer.subscribe({ topic, fromBeginning: false });
        const messages: MqMessage[] = [];
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), TAIL_TIMEOUT_MS);
          void consumer
            .run({
              eachMessage: async ({ message }) => {
                const body = (message.value ?? Buffer.alloc(0)).toString('utf8');
                const headers: Record<string, string> = {};
                if (message.headers) {
                  for (const [k, v] of Object.entries(message.headers)) {
                    if (v !== null && v !== undefined) headers[k] = v.toString('utf8');
                  }
                }
                messages.push({
                  key: message.key?.toString('utf8'),
                  body,
                  format: detectFormat(body),
                  timestamp: message.timestamp ? Number(message.timestamp) : undefined,
                  headers: Object.keys(headers).length > 0 ? headers : undefined
                });
                if (messages.length >= count) {
                  clearTimeout(timer);
                  resolve();
                }
              }
            })
            .catch(() => resolve());
        });
        return messages;
      } finally {
        await consumer.disconnect();
      }
    },
    async publish(topic, body, headers, key) {
      const producer = kafka.producer();
      await producer.connect();
      try {
        await producer.send({
          topic,
          messages: [{ key, value: body, headers: headers ?? {} }]
        });
      } finally {
        await producer.disconnect();
      }
    }
  };
}

// ── ActiveMQ Artemis（STOMP over TCP，stompit） ───────────────────────

async function connectActiveMq(cfg: MqConnectionConfig): Promise<MqDriver> {
  const stompit = loadMqDriver('activemq') as StompitModule;
  const client = await new Promise<StompitClient>((resolve, reject) => {
    stompit.connect(
      {
        host: cfg.host,
        port: cfg.port,
        connectHeaders: {
          host: '/',
          login: cfg.user || 'artemis',
          passcode: resolveSecret(cfg.password || '') || 'artemis',
          'heart-beat': '5000,5000'
        },
        // 连接/握手超时：stompit 默认无超时，网络黑洞时永久挂起（配合 withMqTimeout 双保险）
        connectTimeout: MQ_OP_TIMEOUT_MS
      },
      (err, cl) => {
        if (err) reject(new Error(`连接失败：${err.message}`));
        else if (cl) resolve(cl);
        else reject(new Error('连接失败：未返回客户端'));
      }
    );
  });

  return {
    async close() {
      await new Promise<void>((resolve) => client.disconnect(() => resolve()));
    },
    async listDestinations() {
      // STOMP 协议无列表能力（Artemis 管理 API 为 Jolokia，路径/版本相关），降级为手工输入队列名
      return {
        destinations: [],
        error: 'STOMP 无法列出队列，请直接输入队列名进行收发'
      };
    },
    async tail(destination, count) {
      const messages: MqMessage[] = [];
      await new Promise<void>((resolve) => {
        // ack: 'client'：手动确认模式，预览语义下收到后不 ack 也不 nack，
        // 消息在取消订阅/会话结束时由 broker 重新入队，不真实消费（与 RabbitMQ 预览语义一致）
        const sub = client.subscribe({ destination, ack: 'client' }, (err, message) => {
          if (err || !message) return;
          const chunks: Buffer[] = [];
          message.on('data', (d: Buffer) => chunks.push(d));
          message.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(message.headers ?? {})) {
              if (k === 'destination' || k === 'message-id' || k === 'content-length') continue;
              headers[k] = String(v);
            }
            messages.push({
              body,
              format: detectFormat(body),
              headers: Object.keys(headers).length > 0 ? headers : undefined
            });
            if (messages.length >= count) {
              clearTimeout(timer);
              sub.unsubscribe();
              resolve();
            }
          });
        });
        // 超时兜底：无新消息时结束等待
        const timer = setTimeout(() => {
          sub.unsubscribe();
          resolve();
        }, TAIL_TIMEOUT_MS);
      });
      return messages;
    },
    async publish(destination, body, headers) {
      client.send({ destination, headers }, body);
    }
  };
}

// ── 连接生命周期 ─────────────────────────────────────────────────────

async function buildDriver(cfg: MqConnectionConfig, onClose?: () => void): Promise<MqDriver> {
  switch (cfg.kind) {
    case 'rabbitmq':
      return connectRabbit(cfg, onClose);
    case 'kafka':
      return connectKafka(cfg);
    case 'activemq':
      return connectActiveMq(cfg);
    case 'rocketmq':
      throw new Error('RocketMQ 暂无可用纯 JS 驱动，开发中。');
    default:
      // 防御：非法 kind（含 undefined）直接拒绝，防止 undefined 驱动混入连接池
      throw new Error(`不支持的连接类型: ${String(cfg?.kind)}`);
  }
}

async function testMqConnection(cfg: MqConnectionConfig): Promise<MqConnectResult> {
  try {
    // 连接建立（amqp/stompit connect 无默认超时，网络黑洞时可能永久挂起）与关闭都包超时兜底
    const driver = await withMqTimeout(
      () => buildDriver(cfg),
      '连接测试超时：主机不可达或端口未开放'
    );
    await withMqTimeout(() => driver.close(), '连接关闭超时');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: safeString(error) ?? '连接失败' };
  }
}

async function connectMq(cfg: MqConnectionConfig): Promise<MqConnectResult> {
  try {
    await disconnectMq(cfg.id); // 已存在连接先断开（重新连接）
    const driver = await withMqTimeout(
      () => buildDriver(cfg, () => handleMqClosed(cfg.id, cfg.name)),
      '连接超时：主机不可达或端口未开放'
    );
    connections.set(cfg.id, driver);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: safeString(error) ?? '连接失败' };
  }
}

async function disconnectMq(id: string): Promise<void> {
  const driver = connections.get(id);
  if (!driver) return;
  connections.delete(id);
  try {
    // 半死连接的 close() 可能挂起（amqplib conn.close 等待服务器响应），超时兜底不阻塞
    await withMqTimeout(() => driver.close(), '关闭连接超时');
  } catch {
    // 关闭失败不阻塞
  }
}

// ── IPC 注册 ─────────────────────────────────────────────────────────

export function registerMqHandlers(): void {
  ipcMain.handle(IpcChannels.MQ_ENSURE_DRIVER, async (_e, kind: MqKind) => {
    const res = await ensureMqDriver(kind);
    // 重新下载后使已缓存的旧驱动模块失效（升级后加载新版本）
    if (res.ok) clearDriverCache();
    return res;
  });
  ipcMain.handle(IpcChannels.MQ_LIST_DRIVERS, () => listMqDrivers());
  ipcMain.handle(IpcChannels.MQ_TEST, (_e, cfg: MqConnectionConfig) => testMqConnection(cfg));
  ipcMain.handle(IpcChannels.MQ_CONNECT, (_e, cfg: MqConnectionConfig) => connectMq(cfg));
  ipcMain.handle(IpcChannels.MQ_IS_CONNECTED, (_e, id: string) => connections.has(id));
  ipcMain.handle(IpcChannels.MQ_DISCONNECT, (_e, id: string) => disconnectMq(id));
  ipcMain.handle(IpcChannels.MQ_LIST_DESTINATIONS, async (_e, id: string) => {
    const driver = connections.get(id);
    if (!driver) return { destinations: [], error: '连接未建立' };
    try {
      return await withMqTimeout(
        () => driver.listDestinations(),
        '读取列表超时：连接可能已断开，请重新连接'
      );
    } catch (error) {
      return { destinations: [], error: safeString(error) ?? '读取列表失败' };
    }
  });
  ipcMain.handle(
    IpcChannels.MQ_TAIL,
    async (_e, id: string, destination: string, count: number): Promise<MqTailResult> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, messages: [], error: '连接未建立' };
      // count 边界钳制：负数/NaN/超大值会导致死循环或长时间等待（1~500）
      const safeCount = Math.min(Math.max(Math.floor(Number(count) || 1), 1), 500);
      try {
        const messages = await withMqTimeout(
          () => driver.tail(destination, safeCount),
          '拉取超时：连接可能已断开，请重新连接'
        );
        return { ok: true, messages };
      } catch (error) {
        return { ok: false, messages: [], error: safeString(error) ?? '拉取失败' };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_PUBLISH,
    async (
      _e,
      id: string,
      destination: string,
      body: string,
      headers?: Record<string, string>,
      key?: string,
      destType?: 'queue' | 'exchange',
      persist?: boolean
    ): Promise<MqPublishResult> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      try {
        await withMqTimeout(
          () => driver.publish(destination, body, headers, key, destType, persist),
          // 超时后消息可能已实际入队（写入成功但响应丢失）：提示先检查队列，避免盲目重发造成重复
          '发送超时：连接可能已断开；消息可能已发出，请先到队列确认再决定是否重发'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '发送失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_PURGE,
    async (_e, id: string, destination: string): Promise<MqPublishResult> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.purge) {
        return { ok: false, error: '当前消息队列类型不支持清空消息（仅 RabbitMQ 支持 purge）' };
      }
      try {
        await withMqTimeout(
          () => driver.purge!(destination),
          '清空超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '清空失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_MESSAGE,
    async (_e, id: string, destination: string, body: string): Promise<MqDeleteResult> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, deleted: false, error: '连接未建立' };
      if (!driver.deleteMessage) {
        return {
          ok: false,
          deleted: false,
          error: '当前消息队列类型不支持删除单条消息（仅 RabbitMQ 支持）'
        };
      }
      try {
        const deleted = await withMqTimeout(
          () => driver.deleteMessage!(destination, body),
          '删除超时：连接可能已断开，请重新连接'
        );
        return { ok: true, deleted };
      } catch (error) {
        return { ok: false, deleted: false, error: safeString(error) ?? '删除失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_LIST_BINDINGS,
    async (
      _e,
      id: string,
      exchange: string
    ): Promise<{ ok: boolean; bindings?: MqBinding[]; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.listBindings)
        return { ok: false, error: '当前消息队列类型不支持绑定管理（仅 RabbitMQ 支持）' };
      try {
        const bindings = await withMqTimeout(
          () => driver.listBindings!(exchange),
          '读取绑定超时：连接可能已断开，请重新连接'
        );
        return { ok: true, bindings };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '读取绑定失败' };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_BIND_QUEUE,
    async (
      _e,
      id: string,
      exchange: string,
      queue: string,
      routingKey: string
    ): Promise<{ ok: boolean; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.bindQueue)
        return { ok: false, error: '当前消息队列类型不支持绑定管理（仅 RabbitMQ 支持）' };
      const bindErr = validateBindingParams(exchange, queue, routingKey);
      if (bindErr) return { ok: false, error: bindErr };
      try {
        await withMqTimeout(
          () => driver.bindQueue!(exchange, queue, routingKey),
          '绑定超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '绑定失败' };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_UNBIND_QUEUE,
    async (
      _e,
      id: string,
      exchange: string,
      queue: string,
      routingKey: string
    ): Promise<{ ok: boolean; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.unbindQueue)
        return { ok: false, error: '当前消息队列类型不支持绑定管理（仅 RabbitMQ 支持）' };
      const unbindErr = validateBindingParams(exchange, queue, routingKey);
      if (unbindErr) return { ok: false, error: unbindErr };
      try {
        await withMqTimeout(
          () => driver.unbindQueue!(exchange, queue, routingKey),
          '解除绑定超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '解除绑定失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_CREATE_QUEUE,
    async (
      _e,
      id: string,
      name: string,
      opts?: { durable?: boolean; args?: Record<string, unknown> }
    ): Promise<{ ok: boolean; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.createQueue)
        return { ok: false, error: '当前消息队列类型不支持创建队列（仅 RabbitMQ 支持）' };
      // 名称校验（非空/长度上限）在服务端调用前拦截，防止空名误操作 vhost 根路径
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      try {
        await withMqTimeout(
          () => driver.createQueue!(name, opts),
          '创建队列超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '创建队列失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_QUEUE,
    async (_e, id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.deleteQueue)
        return { ok: false, error: '当前消息队列类型不支持删除队列（仅 RabbitMQ 支持）' };
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      try {
        await withMqTimeout(
          () => driver.deleteQueue!(name),
          '删除队列超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '删除队列失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_CREATE_EXCHANGE,
    async (
      _e,
      id: string,
      name: string,
      type: string,
      opts?: { durable?: boolean }
    ): Promise<{ ok: boolean; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.createExchange)
        return { ok: false, error: '当前消息队列类型不支持创建交换机（仅 RabbitMQ 支持）' };
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      // 类型白名单：拒绝未知交换机类型，防止管理 API 误用
      const typeCheck = validateExchangeType(type);
      if (typeCheck.error) return { ok: false, error: typeCheck.error };
      try {
        await withMqTimeout(
          () => driver.createExchange!(name, typeCheck.type!, opts),
          '创建交换机超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '创建交换机失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_EXCHANGE,
    async (_e, id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.deleteExchange)
        return { ok: false, error: '当前消息队列类型不支持删除交换机（仅 RabbitMQ 支持）' };
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      // amq.* 是 RabbitMQ 内置交换机（broker 自带），删除会被服务端拒绝，直接友好拦截
      // （用 trim 后的值比较，防 " amq.x" 之类空白前缀绕过）
      if (name.trim().startsWith('amq.')) {
        return { ok: false, error: 'amq.* 是 RabbitMQ 内置交换机，不可删除' };
      }
      try {
        await withMqTimeout(
          () => driver.deleteExchange!(name),
          '删除交换机超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '删除交换机失败' };
      }
    }
  );

  // 应用退出时统一关闭全部 MQ 连接（长连接常驻主进程，不随窗口销毁释放）
  app.on('before-quit', () => {
    const ids = [...connections.keys()];
    void Promise.allSettled(ids.map((id) => disconnectMq(id)));
  });
}
