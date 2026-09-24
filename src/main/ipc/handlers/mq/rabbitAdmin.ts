import type { MqBinding, MqConnectionConfig, MqDestination, MqExchangeType } from '@shared/types';
import { lazyRequire } from '../../../lazyRequire';
import { resolveTlsOptions, type ResolvedTlsOptions } from '../../tls';
import { safeString } from './util';

// ── RabbitMQ Management API 辅助 ─────────────────────────────────────

/** Management API 请求超时：fetch 默认无超时，连接半死时可能永久挂起，超时兜底保证必有反馈 */
const MGMT_TIMEOUT_MS = 8_000;
/** 交换机种类白名单（Management API 校验，拒绝未知类型） */
const EXCHANGE_TYPES: readonly MqExchangeType[] = ['direct', 'fanout', 'topic', 'headers'];
/** 队列/交换机名称长度上限（RabbitMQ 命名约束） */
const DEST_NAME_MAX = 255;

/** 名称校验：非空 + 长度上限，空名会匹配 vhost 根路径造成误操作 */
export function validateDestName(name: string): string | null {
  const n = name.trim();
  if (!n) return '名称不能为空';
  if (n.length > DEST_NAME_MAX) return `名称长度不能超过 ${DEST_NAME_MAX} 个字符`;
  return null;
}

/** 交换机种类校验：返回规范化值或错误信息（白名单外拒绝，防管理 API 误用） */
export function validateExchangeType(type: string): { type?: MqExchangeType; error?: string } {
  if (!EXCHANGE_TYPES.includes(type as MqExchangeType)) {
    return { error: `不支持的交换机类型: ${type}（可选 ${EXCHANGE_TYPES.join('/')}）` };
  }
  return { type: type as MqExchangeType };
}

/** 绑定参数校验：交换机名/队列名/路由键均为 AMQP shortstr（≤255 字节），超长直接拒绝，避免提交后被服务端 4xx */
export function validateBindingParams(
  exchange: string,
  queue: string,
  routingKey: string
): string | null {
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

/** Node fetch 接受的 dispatcher（从 RequestInit 取类型：undici 自带 types 与 @types/node 的
 *  undici-types 是两套定义，直接 import undici 的 Dispatcher 会得到不可满足的交叉类型） */
type FetchDispatcher = NonNullable<RequestInit['dispatcher']>;

/** TLS 选项相同的请求复用同一个 Agent（每次请求新建会不断产生连接池与 socket，最终耗尽情柄） */
let tlsAgentCache: { key: string; agent: FetchDispatcher } | null = null;

/** 按 TLS 选项构造/复用 undici Agent（connect 选项即 Node tls.connect 的那套） */
function tlsDispatcher(tls: ResolvedTlsOptions): FetchDispatcher {
  const key = `${tls.rejectUnauthorized}|${tls.ca ?? ''}|${tls.cert ?? ''}|${tls.key ?? ''}`;
  if (tlsAgentCache?.key === key) return tlsAgentCache.agent;
  // 延迟加载 undici：仅启用 HTTPS 管理 API 的连接才会加载，不增加常规启动开销
  const { Agent } = lazyRequire<typeof import('undici')>('undici');
  const agent = new Agent({ connect: { ...tls } }) as unknown as FetchDispatcher;
  tlsAgentCache = { key, agent };
  return agent;
}

/** Management API 请求（带超时兜底 + Basic 认证），超时/网络错误统一抛错 */
export async function fetchMgmt(
  url: string,
  auth: string,
  init?: RequestInit,
  tls?: ResolvedTlsOptions
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MGMT_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      headers: { Authorization: `Basic ${auth}`, ...(init?.headers ?? {}) },
      signal: controller.signal,
      // HTTPS 管理 API 的证书校验策略：management 插件普遍使用自签名证书，
      // 未配置时放行（与其余驱动一致），配置 CA 后严格校验；
      // http 管理端口不做任何处理（dispatcher 对明文请求无副作用）
      ...(tls && url.startsWith('https:') ? { dispatcher: tlsDispatcher(tls) } : {})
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

/** Management API 响应体大小上限：数千队列的 JSON 可达数十 MB，流式累计超限即拒绝
 *  （对齐 jolokia.ts 的 1MB 截断逻辑，防止异常/超大响应撑爆主进程内存） */
const MGMT_RESPONSE_MAX = 1_048_576;

/** 读取 Management API 响应体并解析 JSON：流式累计，超 1MB 即中断并抛错 */
async function readMgmtJson(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return res.json(); // 无响应体（罕见）：退回默认解析
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > MGMT_RESPONSE_MAX) {
      await reader.cancel();
      throw new Error('Management API 响应过大（超过 1MB）');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * 安全关闭 channel：连接断开时 channel 可能已被服务器关闭，此时 close() 会抛
 * “IllegalOperationError: Channel closed”并掩盖真实错误，改用 destroy 兜底不抛错。
 */
export async function closeChannel(ch: {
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

// ── RabbitMQ Management API 客户端 ───────────────────────────────────
// 队列/交换机列表、绑定管理、生命周期（创建/删除）均走 Management API（HTTP），
// 与 amqp 通道操作（tail / publish）分离，connectRabbit 只负责组装驱动。

/** Management API 客户端：从连接配置派生端口/协议/认证，封装列表与生命周期操作 */
export interface RabbitMgmt {
  /** 管理端口（amqp 非 5672 时 = amqp + 10000；默认 5672 → 15672，TLS: 5671 → 15671） */
  mgmtPort: number;
  /** 列表（队列 + 交换机 + 绑定关系，识别死信队列） */
  listDestinations(): Promise<{ destinations: MqDestination[]; error?: string }>;
  /** 列出指定交换机上的队列绑定 */
  listBindings(exchange: string): Promise<MqBinding[]>;
  /** 绑定队列到交换机 */
  bindQueue(exchange: string, queue: string, routingKey: string): Promise<void>;
  /** 解除队列与交换机的绑定 */
  unbindQueue(exchange: string, queue: string, routingKey: string): Promise<void>;
  /** 创建队列（durable + 扩展参数 arguments） */
  createQueue(
    name: string,
    opts?: { durable?: boolean; args?: Record<string, unknown> }
  ): Promise<void>;
  /** 删除队列 */
  deleteQueue(name: string): Promise<void>;
  /** 创建交换机 */
  createExchange(name: string, type: MqExchangeType, opts?: { durable?: boolean }): Promise<void>;
  /** 删除交换机 */
  deleteExchange(name: string): Promise<void>;
}

/**
 * 构造 Management API 客户端。
 * @param password 已解密的连接密码（调用方 resolveSecret 一次，此处直接使用）
 * @param tls 连接是否启用 TLS（管理 API 同步走 https，避免 Basic 认证明文传输）
 */
export function createRabbitMgmt(
  cfg: MqConnectionConfig,
  password: string,
  tls: boolean
): RabbitMgmt {
  // 管理端口约定：amqp 非 5672 时 = amqp + 10000；默认 5672 → 15672（TLS: 5671 → 15671）
  const mgmtPort = cfg.port === 5672 ? 15672 : cfg.port + 10000;
  // TLS 时 Management API 走 https（管理插件默认 TLS 端口 15671），避免 Basic 认证明文传输
  const mgmtProto = tls ? 'https' : 'http';
  const auth = Buffer.from(`${cfg.user || 'guest'}:${password || 'guest'}`).toString('base64');
  const vhostEnc = encodeURIComponent(cfg.vhost || '/');
  const base = (path: string): string => `${mgmtProto}://${cfg.host}:${mgmtPort}${path}`;
  // TLS 选项在此解析一次（与 amqps 连接共用同一份配置）并绑定进请求包装，
  // 使下方十余处调用无需逐个追加参数——漏传一处就是「某个操作悄悄退回严格校验」的静默差异。
  // 签名与 fetchMgmt 保持一致（第二个 auth 参数由闭包提供，调用点无需改动）
  const tlsOptions = resolveTlsOptions(cfg, tls);
  const mgmtFetch = (url: string, _auth: string, init?: RequestInit): Promise<Response> =>
    fetchMgmt(url, auth, init, tlsOptions);

  return {
    mgmtPort,
    async listDestinations() {
      try {
        // 列表 URL 全部带 vhost 路径（/api/queues/${vhostEnc} 等）：Management API 的
        // 全局端点会返回集群所有 vhost 的队列，?columns=... 又丢弃 vhost 字段——
        // 多 vhost 集群下其他 vhost 队列会混入、dlqMap 跨 vhost 误判、删除/清空
        // 可能作用于配置 vhost 的同名队列（误删风险）。vhost 路径限定后天然隔离。
        const [queuesRes, exRes, bindRes] = await Promise.all([
          mgmtFetch(
            base(`/api/queues/${vhostEnc}?columns=name,messages,consumers,arguments`),
            auth
          ),
          mgmtFetch(base(`/api/exchanges/${vhostEnc}?columns=name,type`), auth),
          // 绑定关系：识别死信队列（绑定到某死信交换机的队列 = 死信落点）
          mgmtFetch(
            base(`/api/bindings/${vhostEnc}?columns=source,destination,destination_type`),
            auth
          )
        ]);
        if (!queuesRes.ok || !exRes.ok || !bindRes.ok) {
          return {
            destinations: [],
            error: `Management API 访问失败（HTTP ${queuesRes.status}）：请确认已启用 Management 插件并开放 ${mgmtPort} 端口`
          };
        }
        const queues = (await readMgmtJson(queuesRes)) as Array<{
          name: string;
          messages: number;
          consumers: number;
          arguments?: Record<string, unknown>;
        }>;
        const exchanges = (await readMgmtJson(exRes)) as Array<{ name: string; type: string }>;
        const bindings = (await readMgmtJson(bindRes)) as Array<{
          source: string;
          destination: string;
          destination_type: string;
        }>;
        // 死信交换机集合：所有队列声明的 x-dead-letter-exchange（消息被拒/过期后转发到这里）
        const dlxSet = new Set<string>();
        for (const q of queues) {
          const dlx = q.arguments?.['x-dead-letter-exchange'];
          if (typeof dlx === 'string' && dlx) dlxSet.add(dlx);
        }
        // 死信队列 → 来源交换机列表：绑定到死信交换机上的队列即死信落点（精确识别，不依赖命名约定）
        const dlqMap = new Map<string, string[]>();
        for (const b of bindings) {
          if (b.destination_type !== 'queue' || !dlxSet.has(b.source)) continue;
          const list = dlqMap.get(b.destination) ?? [];
          if (!list.includes(b.source)) list.push(b.source);
          dlqMap.set(b.destination, list);
        }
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
                  : undefined,
              // 该队列接收死信：绑定到了某个死信交换机（dlqFrom 有值 = 死信队列）
              dlqFrom: dlqMap.get(q.name)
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
    async listBindings(exchange) {
      const res = await mgmtFetch(base(`/api/bindings/${vhostEnc}`), auth);
      if (!res.ok)
        throw new Error(`无法读取绑定列表（HTTP ${res.status}）：请确认 Management 插件可用`);
      const all = (await readMgmtJson(res)) as Array<{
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
      const res = await mgmtFetch(
        base(
          `/api/bindings/${vhostEnc}/e/${encodeURIComponent(exchange)}/q/${encodeURIComponent(queue)}`
        ),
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
      // Management API 的 properties_key 编码：空路由键（fanout 绑定）用 ~ 表示，
      // 直接用空字符串会 404 找不到绑定
      const props = encodeURIComponent(routingKey || '~');
      const res = await mgmtFetch(
        base(
          `/api/bindings/${vhostEnc}/e/${encodeURIComponent(exchange)}/q/${encodeURIComponent(queue)}/${props}`
        ),
        auth,
        { method: 'DELETE' }
      );
      if (res.status !== 204 && !res.ok) {
        throw new Error(`解除绑定失败（HTTP ${res.status}）：请确认绑定存在`);
      }
    },
    async createQueue(name, opts) {
      const res = await mgmtFetch(
        base(`/api/queues/${vhostEnc}/${encodeURIComponent(name)}`),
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
      const res = await mgmtFetch(
        base(`/api/queues/${vhostEnc}/${encodeURIComponent(name)}`),
        auth,
        { method: 'DELETE' }
      );
      if (res.status !== 204 && !res.ok) {
        // 409 = 队列有消费者正在使用，删除会被拒绝
        throw new Error(`删除队列失败（HTTP ${res.status}）：队列不存在，或有消费者正在使用`);
      }
    },
    async createExchange(name, type, opts) {
      const res = await mgmtFetch(
        base(`/api/exchanges/${vhostEnc}/${encodeURIComponent(name)}`),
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
      const res = await mgmtFetch(
        base(`/api/exchanges/${vhostEnc}/${encodeURIComponent(name)}`),
        auth,
        { method: 'DELETE' }
      );
      if (res.status !== 204 && !res.ok) {
        throw new Error(`删除交换机失败（HTTP ${res.status}）：交换机不存在，或仍有队列绑定`);
      }
    }
  };
}
