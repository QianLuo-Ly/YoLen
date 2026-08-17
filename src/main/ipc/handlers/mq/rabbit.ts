import type * as Amqp from 'amqplib';
import type { MqConnectionConfig, MqMessage } from '@shared/types';
import {
  detectFormat,
  loadMqDriver,
  MQ_OP_TIMEOUT_MS,
  resolveSecret,
  safeString,
  type MqDriver
} from './util';
import { closeChannel, createRabbitMgmt } from './rabbitAdmin';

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
  // 列表 / 绑定 / 生命周期操作统一走 Management API（端口/协议/认证由客户端派生）
  const mgmt = createRabbitMgmt(cfg, password, tls);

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
      return mgmt.listDestinations();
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
      return mgmt.listBindings(exchange);
    },
    async bindQueue(exchange, queue, routingKey) {
      return mgmt.bindQueue(exchange, queue, routingKey);
    },
    async unbindQueue(exchange, queue, routingKey) {
      return mgmt.unbindQueue(exchange, queue, routingKey);
    },

    // ── 队列 / 交换机生命周期管理（Management API） ─────────────────────
    async createQueue(name, opts) {
      return mgmt.createQueue(name, opts);
    },
    async deleteQueue(name) {
      return mgmt.deleteQueue(name);
    },
    async createExchange(name, type, opts) {
      return mgmt.createExchange(name, type, opts);
    },
    async deleteExchange(name) {
      return mgmt.deleteExchange(name);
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
