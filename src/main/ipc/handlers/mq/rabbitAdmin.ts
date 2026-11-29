import type {
  MqBinding,
  MqConnectionConfig,
  MqDestination,
  MqExchangeType,
  MqMetricsGroup
} from '@shared/types';
import { proxyFetch } from '../../../proxy';
import { resolveTlsOptions, tlsDispatcher, type ResolvedTlsOptions } from '../../security/tls';
import { safeString } from './util';
import {
  formatBytes,
  formatCount,
  formatPercent,
  formatRate,
  formatUptime,
  metric,
  numOf,
  strOf,
  uptimeSeconds,
  usageTone
} from './metrics';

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
    return await proxyFetch(url, {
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
  /** 采集监控指标（overview + nodes 聚合，见实现注释） */
  metrics(): Promise<MqMetricsGroup[]>;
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
    },
    async metrics() {
      // overview 给对象数量与消息速率，nodes 给资源水位（内存/磁盘/文件描述符）。
      // 两者都失败才抛错：单接口失败时仍返回另一半，避免一个端点 403 让整个面板空白。
      // 并行而不是串行：单请求上限 8s，串行最坏 16s 会先撞外层 withMqTimeout（10s），
      // 管理端口「能连上但不应答」时用户只会看到无信息量的超时。
      const [overviewRes, nodesRes] = await Promise.all([
        mgmtFetch(base('/api/overview'), auth).catch(() => null),
        mgmtFetch(base('/api/nodes'), auth).catch(() => null)
      ]);
      const limited = (await readMgmtJsonOrNull(overviewRes)) as Record<string, unknown> | null;
      const nodes = (await readMgmtJsonOrNull(nodesRes)) as Array<Record<string, unknown>> | null;
      if (!limited && !nodes) {
        // 保留 HTTP 状态用于定位：401/403 是「账号没 management 权限」，与「插件没开/端口不通」
        // 是完全不同的处置方向，笼统说「确认插件已启用」会把人往错的方向带
        const status = [overviewRes, nodesRes]
          .map((r) => r?.status)
          .find((s) => s !== undefined && s !== 200);
        if (status === 401 || status === 403) {
          throw new Error(
            `Management API 拒绝访问（HTTP ${status}）：账号缺少 management 权限（需 administrator 或 management tag）`
          );
        }
        throw new Error(
          `无法读取监控数据：请确认 Management 插件已启用且端口 ${mgmtPort} 可达${
            status ? `（HTTP ${status}）` : ''
          }`
        );
      }
      const groups: MqMetricsGroup[] = [];

      if (limited) {
        const queueTotals = limited.queue_totals;
        const objectTotals = limited.object_totals;
        const stats = limited.message_stats;
        groups.push({
          title: '对象',
          metrics: [
            metric('连接', formatCount(numOf(objectTotals, 'connections'))),
            metric('通道', formatCount(numOf(objectTotals, 'channels'))),
            metric('队列', formatCount(numOf(objectTotals, 'queues'))),
            metric('消费者', formatCount(numOf(objectTotals, 'consumers'))),
            metric('交换机', formatCount(numOf(objectTotals, 'exchanges')))
          ]
        });
        groups.push({
          title: '消息',
          metrics: [
            metric('就绪', formatCount(numOf(queueTotals, 'messages_ready')), {
              hint: '等待投递的消息数'
            }),
            metric('未确认', formatCount(numOf(queueTotals, 'messages_unacknowledged')), {
              hint: '已投递但消费者尚未 ack 的消息数'
            }),
            metric('积压合计', formatCount(numOf(queueTotals, 'messages')), {
              // /api/overview 的 queue_totals 是 broker 级统计：含所有 vhost，不是当前 vhost
              hint: 'broker 内全部队列的消息总数（含未确认，不限当前 vhost）'
            }),
            metric('发布速率', formatRate(numOf(stats, 'publish_details', 'rate')), {
              hint: '整个 broker 的消息发布速率'
            }),
            metric('投递速率', formatRate(numOf(stats, 'deliver_get_details', 'rate')), {
              hint: '投递给消费者的速率（含重投递）'
            }),
            metric('确认速率', formatRate(numOf(stats, 'ack_details', 'rate')), {
              hint: '消费者 ack 的速率'
            }),
            metric('重投递速率', formatRate(numOf(stats, 'redeliver_details', 'rate')), {
              hint: '被重新投递的速率，持续偏高说明消费端在失败重试'
            })
          ]
        });
        groups.push({
          title: '集群',
          metrics: [
            metric('版本', strOf(limited, 'rabbitmq_version') ?? '—'),
            metric('集群名', strOf(limited, 'cluster_name') ?? '—'),
            metric('Erlang', strOf(limited, 'erlang_version') ?? '—')
          ]
        });
      }

      if (nodes && nodes.length > 0) {
        // 多节点聚合：资源水位相加（内存/句柄）与取最小值（磁盘）更接近「集群还剩多少余量」
        let memUsed = 0;
        let memLimit = 0;
        let fdUsed = 0;
        let fdTotal = 0;
        let diskFree: number | undefined;
        let runQueue = 0;
        let partitions = 0;
        for (const node of nodes) {
          memUsed += numOf(node, 'mem_used') ?? 0;
          memLimit += numOf(node, 'mem_limit') ?? 0;
          fdUsed += numOf(node, 'fd_used') ?? 0;
          fdTotal += numOf(node, 'fd_total') ?? 0;
          runQueue += numOf(node, 'run_queue') ?? 0;
          const free = numOf(node, 'disk_free');
          if (free !== undefined)
            diskFree = diskFree === undefined ? free : Math.min(diskFree, free);
          const parts = node.partitions;
          if (Array.isArray(parts)) partitions += parts.length;
        }
        const memPct = memLimit > 0 ? (memUsed / memLimit) * 100 : undefined;
        const fdPct = fdTotal > 0 ? (fdUsed / fdTotal) * 100 : undefined;
        const metrics = [
          metric('节点', formatCount(nodes.length)),
          metric(
            '内存',
            `${formatBytes(memUsed)}${memLimit > 0 ? ` / ${formatBytes(memLimit)}` : ''}`,
            {
              hint: '已用 / 上限（memory watermark）',
              tone: usageTone(memPct)
            }
          ),
          metric('内存占用', formatPercent(memPct), { tone: usageTone(memPct) }),
          metric('磁盘剩余', formatBytes(diskFree), {
            hint: '各节点最小值（低于 disk_free_limit 会阻塞发布）',
            tone: diskFree !== undefined && diskFree < 1.5 * 1024 ** 3 ? 'warn' : undefined
          }),
          metric('文件句柄', `${formatCount(fdUsed)} / ${formatCount(fdTotal)}`, {
            tone: usageTone(fdPct)
          }),
          metric('Erlang 进程队列', formatCount(runQueue), {
            hint: 'run_queue 持续偏高说明调度拥塞'
          }),
          // /api/nodes 的 uptime 是毫秒（官方 schema：Time since the Erlang VM started,
          // in milliseconds），必须经 uptimeSeconds 换算——直接喂 formatUptime 会把
          // 2 小时显示成「83 天 8 小时」
          metric('运行时长', formatUptime(uptimeSeconds(numOf(nodes[0], 'uptime'))))
        ];
        if (partitions > 0) {
          metrics.push(
            metric('网络分区', `${partitions} 处`, {
              hint: '集群出现网络分区，可能导致队列数据不一致',
              tone: 'danger'
            })
          );
        }
        groups.push({ title: '资源', metrics });
      }
      return groups;
    }
  };
}

/** 解析 Management API 响应；响应缺失/非 2xx/解析失败一律返回 null（指标面板容忍单接口失败） */
async function readMgmtJsonOrNull(res: Response | null): Promise<unknown> {
  if (!res || !res.ok) return null;
  try {
    return await readMgmtJson(res);
  } catch {
    return null;
  }
}
