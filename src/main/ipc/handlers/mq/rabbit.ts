import type * as Amqp from 'amqplib';
import type { MqConnectionConfig, MqExchangeType, MqMessage } from '@shared/types';
import {
  detectFormat,
  loadMqDriver,
  MQ_OP_TIMEOUT_MS,
  resolveSecret,
  safeString,
  type MqDriver
} from './util';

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
export async function fetchMgmt(url: string, auth: string, init?: RequestInit): Promise<Response> {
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

export async function connectRabbit(
  cfg: MqConnectionConfig,
  onClose?: () => void
): Promise<MqDriver> {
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
        const [queuesRes, exRes, bindRes] = await Promise.all([
          fetchMgmt(
            `${mgmtProto}://${cfg.host}:${mgmtPort}/api/queues?columns=name,messages,consumers,arguments`,
            auth
          ),
          fetchMgmt(`${mgmtProto}://${cfg.host}:${mgmtPort}/api/exchanges?columns=name,type`, auth),
          // 绑定关系：识别死信队列（绑定到某死信交换机的队列 = 死信落点）
          fetchMgmt(
            `${mgmtProto}://${cfg.host}:${mgmtPort}/api/bindings?columns=source,destination,destination_type`,
            auth
          )
        ]);
        if (!queuesRes.ok || !exRes.ok || !bindRes.ok) {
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
        const bindings = (await bindRes.json()) as Array<{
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
