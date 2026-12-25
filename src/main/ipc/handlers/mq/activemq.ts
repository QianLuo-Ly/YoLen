import type { MqConnectionConfig, MqMessage } from '@shared/types';
import { detectJsonFormat } from '@shared/utils';
import {
  createTailByteBudget,
  loadMqDriver,
  resolveSecret,
  TAIL_TIMEOUT_MS,
  TAIL_QUIET_WINDOW_MS,
  type MqDriver
} from './util';
import { jolokiaBrokerMetrics, probeJolokia, type AmqBrokerType } from './jolokia';
import {
  jolokiaAuth,
  jolokiaCreateQueue,
  jolokiaDeleteMessage,
  jolokiaDeleteQueue,
  jolokiaPurgeQueue
} from './admin';
import { messageOf } from '@shared/utils';

/** STOMP 帧注入防护：destination / header 值含 \r \n \0 会破坏帧结构（伪造 header/命令），一律拒绝 */
const STOMP_CTRL_RE = /[\r\n\0]/;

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
  /** 发送完整消息（内部 frame.write + end，SEND 帧才会真正发出；send() 只建帧不发送） */
  sendString(
    headers: Record<string, string>,
    body: string,
    options?: unknown,
    callback?: (err: Error | null) => void
  ): void;
  disconnect(callback?: (err: Error | null) => void): void;
  /** 强制销毁底层连接（stompit Socket.destroy）：不等待 RECEIPT，用于断开超时兜底 */
  destroy?(): void;
  /** 事件注册（broker 断开/心跳超时时 stompit 会 emit('error')，必须监听避免 uncaughtException） */
  on(event: 'error', listener: (err: Error) => void): this;
  removeListener(event: 'error', listener: (err: Error) => void): this;
}
interface StompitModule {
  connect(
    options: {
      host: string;
      port: number;
      connectHeaders: Record<string, string>;
      // 注意：这里刻意不声明 `ssl`。stompit 虽然支持该选项，但本项目没有接入 STOMP TLS，
      // 声明了却不消费会让后来者以为「已支持」，也让 mq/validate.ts 的校验显得多余。
      // 需要 TLS 时由校验层显式拒绝（见 checkConnectConfig 的 activemq 分支）。
      /** TCP 连接阶段超时（stompit 有效选项，默认 3000ms；网络黑洞时避免永久挂起） */
      timeout?: number;
    },
    callback: (err: Error | null, client?: StompitClient) => void
  ): void;
}

// ── ActiveMQ Artemis（STOMP over TCP，stompit） ───────────────────────

/**
 * STOMP destination 解析（Artemis 2.44 实测，与早期版本行为不同）：
 * - Artemis：destination 原样作为 address 名，SEND/SUBSCRIBE 默认 MULTICAST（广播）语义；
 *   jms.queue./jms.topic.//queue/ 等前缀在 2.44 无特殊处理，不会触发 ANYCAST 或自动建队列。
 *   队列（ANYCAST）必须预先存在（发送/拉取前由 ensureQueueExists 自动创建），裸名即可命中；
 *   topic 用 jms.topic. 前缀或裸名均为广播语义（消息不保留，断开订阅即消失）。
 * - Classic：裸名=队列（发送自动创建），topic 需 `/topic/` 前缀。
 * brokerType 未知时按 Artemis 处理（默认连接类型为 Artemis）。
 */
function stompDest(name: string, type?: string, brokerType?: AmqBrokerType): string {
  // 帧注入防护：队列/topic 名含 \r \n \0 会破坏 SEND/SUBSCRIBE 帧结构（可伪造额外 header/命令）
  if (STOMP_CTRL_RE.test(name)) {
    throw new Error('目的地名称含非法字符（换行/空字符），已拒绝操作');
  }
  if (type !== 'topic') return name;
  return brokerType === 'classic' ? `/topic/${name}` : `jms.topic.${name}`;
}

/**
 * 发送/拉取前确保 ANYCAST 队列存在（Artemis 2.44 实测）：
 * STOMP 的 SEND/SUBSCRIBE 都不会自动创建队列——裸名 SEND 按 default-address-routing-type
 * （2.44 默认 MULTICAST）广播，队列不存在时消息被静默丢弃；jms.queue.//queue/ 前缀同样
 * 不触发建队列（destination 原样作为 address 名）。管理端口可用时探测列表并自动创建
 * （ANYCAST）。Classic 的 STOMP 裸名即队列语义且发送会 auto-create，跳过。
 * 返回 true=已确保 / false=无法确认（无管理端口或探测失败，调用方记录提示）。
 * 探测走 jolokia.ts 的 TTL 缓存（probeJolokia 未过期直接返回；过期返回陈旧结果并后台刷新），
 * 避免每次 tail/publish 全量重探（最坏 ~8s）叠加连接/等待窗口撞 withMqTimeout 10s 兜底。
 */
async function ensureQueueExists(
  cfg: MqConnectionConfig,
  name: string,
  destType: 'queue' | 'topic' | 'exchange' | undefined,
  brokerType: AmqBrokerType | undefined
): Promise<boolean> {
  // topic 走广播语义（消息不保留），无需确保；Classic 裸名即队列且发送自动建队列
  if (destType === 'topic' || brokerType === 'classic') return true;
  const adminPort = cfg.adminPort;
  if (!adminPort || adminPort <= 0) return false;
  const adminPath = cfg.adminPath?.trim();
  const customPath = adminPath
    ? adminPath.startsWith('/')
      ? adminPath
      : `/${adminPath}`
    : undefined;
  const probe = await probeJolokia(cfg.host, adminPort, jolokiaAuth(cfg), customPath, cfg.adminSsl);
  if (!probe.brokerType) return false; // 管理 API 不可用，无法确认/创建（保持原行为发送）
  const exists = probe.destinations.some((d) => d.name === name && d.type === 'queue');
  if (exists) return true;
  try {
    await jolokiaCreateQueue(cfg, name, 'queue');
    return true;
  } catch (error) {
    console.error(`[mq:amq] 自动创建队列失败（${name}）：${messageOf(error)}`);
    return false;
  }
}

/**
 * 建立临时 STOMP 连接（tail / publish 用独立短连接）。
 * 必要性：① stompit 1.0 声明 heart-beat 后不实际发送心跳，Artemis 按 10s TTL 断开长连接；
 * ② Artemis 的 unacked 消息只在会话（连接）关闭时 requeue，共享长连接会把「预览」的消息占住。
 * 短连接用完即断，天然规避这两个问题；建连成本毫秒级，可接受。
 */
function connectTempStomp(cfg: MqConnectionConfig): Promise<StompitClient> {
  const stompit = loadMqDriver('activemq') as StompitModule;
  return new Promise((resolve, reject) => {
    stompit.connect(
      {
        host: cfg.host,
        port: cfg.port,
        connectHeaders: {
          host: '/',
          login: cfg.user || 'artemis',
          passcode: resolveSecret(cfg.password || '') || 'artemis'
        },
        // TCP 连接阶段超时：stompit 的有效选项是 timeout（connectTimeout 会被静默忽略），
        // 网络黑洞时不再依赖默认 3s，给足余量；STOMP 握手阶段该选项不生效，
        // 由调用方 withMqTimeout（10s）统一兜底
        timeout: 5_000
      },
      (err, cl) => {
        if (err) {
          console.error(`[mq:amq] 临时连接失败（${cfg.host}:${cfg.port}）：${err.message}`);
          reject(new Error(`连接失败：${err.message}`));
        } else if (cl) {
          // broker 强制断开/心跳超时：stompit 会 emit('error')，必须监听避免 uncaughtException；
          // 临时连接生命周期短，只记录不触发断线通知（主连接才负责通知渲染层）
          cl.on('error', (e: Error) => {
            console.error(`[mq:amq] 临时连接异常（${cfg.host}:${cfg.port}）：${e.message}`);
          });
          resolve(cl);
        } else {
          reject(new Error('连接失败：未返回客户端'));
        }
      }
    );
  });
}

/**
 * 断开临时连接：正常走 DISCONNECT 帧等 RECEIPT（stompit 回调在 'end'/'error' 时触发）；
 * broker 不回 RECEIPT / 连接半死时回调可能永不触发 → 超时后强制 destroy 底层 TCP，
 * broker 检测到连接断开会把 unacked 消息 requeue（与优雅断开等价），防临时连接泄漏。
 */
function disconnectTemp(client: StompitClient, timeoutMs = 3_000): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.destroy?.();
      finish();
    }, timeoutMs);
    client.disconnect(() => finish());
  });
}

/**
 * 建立 ActiveMQ 连接（stompit，STOMP 1.1/1.2）。
 * @param cfg 连接配置，密码可为 enc: 密文（主进程内解密）
 * @param onClose 连接被动关闭时的回调
 * @returns 已就绪的 MqDriver
 */
export async function connectActiveMq(
  cfg: MqConnectionConfig,
  onClose?: () => void
): Promise<MqDriver> {
  const stompit = loadMqDriver('activemq') as StompitModule;
  const client = await new Promise<StompitClient>((resolve, reject) => {
    stompit.connect(
      {
        host: cfg.host,
        port: cfg.port,
        connectHeaders: {
          host: '/',
          login: cfg.user || 'artemis',
          passcode: resolveSecret(cfg.password || '') || 'artemis'
        },
        // TCP 连接阶段超时：stompit 的有效选项是 timeout（connectTimeout 会被静默忽略）
        timeout: 5_000
      },
      (err, cl) => {
        if (err) reject(new Error(`连接失败：${err.message}`));
        else if (cl) resolve(cl);
        else reject(new Error('连接失败：未返回客户端'));
      }
    );
  });
  // broker 强制断开/心跳超时：stompit 会 emit('error')，必须监听避免 uncaughtException；
  // 同时通知 service 层从连接池移除并推送渲染层刷新「已连接」状态，杜绝连接池假活
  client.on('error', (err: Error) => {
    console.error(`[mq:amq] 连接已断开（${cfg.host}:${cfg.port}）：${err?.message ?? err}`);
    onClose?.();
  });
  // broker 类型：管理 API 探测成功后记录，用于 STOMP topic 前缀（Artemis jms.topic. / Classic /topic/）；
  // 未配置管理端口或探测失败时保持 undefined，stompDest 按 Artemis 默认策略处理
  let brokerType: AmqBrokerType | undefined;

  const driver: MqDriver = {
    async close() {
      // 复用临时连接的同款收尾：broker 不回 DISCONNECT RECEIPT / 连接半死时，
      // disconnect 回调永不触发 → close() 永不返回，socket 也无人关闭
      //（表现为每点一次「断开」漏一条 broker 连接）。超时后 destroy 底层 TCP 即可
      await disconnectTemp(client);
    },
    async listDestinations() {
      // STOMP 协议无列表能力：配置了管理端口（Jolokia）时尝试自动探测队列/主题列表，
      // 探测失败降级为手工输入队列名（附失败原因，便于排查管理端口/账号配置）
      const adminPort = cfg.adminPort;
      if (!adminPort || adminPort <= 0) {
        return {
          destinations: [],
          error: 'STOMP 无法列出队列，请直接输入队列名进行收发'
        };
      }
      // 自定义 Jolokia 路径兜底：缺省自动探测，用户自定义部署（context path 非默认）时手工指定
      const adminPath = cfg.adminPath?.trim();
      const customPath = adminPath
        ? adminPath.startsWith('/')
          ? adminPath
          : `/${adminPath}`
        : undefined;
      // 用户主动拉取列表（连接/刷新按钮）需要新鲜数据：force 跳过 TTL 缓存强制重探并更新缓存，
      // 之后 tail/publish 的 ensureQueueExists 复用该缓存，不再每次全量重探
      const probe = await probeJolokia(
        cfg.host,
        adminPort,
        jolokiaAuth(cfg),
        customPath,
        cfg.adminSsl,
        { force: true }
      );
      // 记录 broker 类型：tail/publish 的 STOMP topic 前缀按此选择（探测命中即记录，
      // 即使队列列表为空——空 broker 手输 topic 名时前缀也必须正确）
      if (probe.brokerType) brokerType = probe.brokerType;
      if (probe.destinations.length > 0) {
        return { destinations: probe.destinations };
      }
      return {
        destinations: [],
        error: `STOMP 无法列出队列，请直接输入队列名进行收发（管理 API 探测失败：${probe.reason}）`
      };
    },
    async metrics() {
      // STOMP 协议没有任何指标能力：只能走 Jolokia（与管理 API 列表同一条链路）
      const adminPort = cfg.adminPort;
      if (!adminPort || adminPort <= 0) {
        throw new Error(
          '未配置管理端口（Jolokia）：STOMP 协议本身不提供 broker 指标，请先在连接配置中填写管理端口'
        );
      }
      const adminPath = cfg.adminPath?.trim();
      const customPath = adminPath
        ? adminPath.startsWith('/')
          ? adminPath
          : `/${adminPath}`
        : undefined;
      return jolokiaBrokerMetrics(cfg.host, adminPort, jolokiaAuth(cfg), customPath, cfg.adminSsl);
    },
    async tail(destination, count, destType?) {
      return (await driver.tailWithLimit?.(destination, count, destType))?.messages ?? [];
    },
    async tailWithLimit(destination, count, destType?) {
      // Artemis 的 unacked 消息只在会话（连接）关闭时 requeue（NACK 不触发 requeue，已实测）：
      // 共享长连接下「预览」会把消息占住，同一连接再次拉取不会重复投递，表现为消息消失。
      // 每次拉取用独立临时连接，收完即断开 → unacked 消息自动回队列，实现预览不消费且可反复拉取。
      // topic 需 broker 专属前缀（Artemis jms.topic. / Classic /topic/）；队列用裸名，
      // 但 Artemis 2.44 裸名订阅在队列不存在时创建临时 MULTICAST 订阅队列（topic 语义），
      // 永远收不到已入队消息——订阅前先确保 ANYCAST 队列存在。
      const dest = stompDest(destination, destType, brokerType);
      if (!(await ensureQueueExists(cfg, destination, destType, brokerType))) {
        console.warn(
          `[mq:amq] tail 无法确认队列存在（${destination}）：可能拉取不到已入队消息（Artemis 需先创建队列）`
        );
      }
      const temp = await connectTempStomp(cfg);
      const messages: MqMessage[] = [];
      const budget = createTailByteBudget();
      try {
        return await new Promise<{ messages: MqMessage[]; truncated: boolean }>(
          (resolve, reject) => {
            // 统一结算：订阅失败 / 收满 / 超时三者互斥（stompit 在连接被 destroy 时
            // 会给订阅回调传 err——此前只 log 不结束，用户会等满超时才得到空列表且无错误提示）
            let settled = false;
            // 静默窗口：消息少于 count 时，收到最后一条后窗口内无新消息即返回，
            // 避免「队列只有几条消息却干等满 TAIL_TIMEOUT_MS」
            let quietTimer: NodeJS.Timeout | null = null;
            const finish = (done: () => void): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (quietTimer) clearTimeout(quietTimer);
              sub.unsubscribe();
              done();
            };
            const done = (): void => resolve({ messages, truncated: budget.truncated });
            const armQuiet = (): void => {
              if (quietTimer) clearTimeout(quietTimer);
              quietTimer = setTimeout(() => finish(done), TAIL_QUIET_WINDOW_MS);
            };
            const sub = temp.subscribe(
              { destination: dest, ack: 'client-individual' },
              (err, message) => {
                if (err) {
                  console.error(`[mq:amq] tail 订阅失败（${dest}）：${err.message}`);
                  finish(() => reject(new Error(`订阅失败：${err.message}`)));
                  return;
                }
                if (!message) return;
                const chunks: Buffer[] = [];
                message.on('data', (d: Buffer) => chunks.push(d));
                message.on('end', () => {
                  const body = Buffer.concat(chunks).toString('utf8');
                  const headers: Record<string, string> = {};
                  for (const [k, v] of Object.entries(message.headers ?? {})) {
                    if (k === 'destination' || k === 'message-id' || k === 'content-length')
                      continue;
                    headers[k] = String(v);
                  }
                  // Artemis STOMP 消息带 timestamp header（毫秒），填充展示时间
                  let timestamp: number | undefined;
                  if (headers['timestamp'] !== undefined) {
                    const ts = Number(headers['timestamp']);
                    if (Number.isFinite(ts)) timestamp = ts;
                  }
                  const item: MqMessage = {
                    body,
                    format: detectJsonFormat(body),
                    headers: Object.keys(headers).length > 0 ? headers : undefined,
                    timestamp
                  };
                  if (!budget.push(item)) {
                    finish(done);
                    return;
                  }
                  messages.push(item);
                  if (messages.length >= count) {
                    finish(done);
                  } else {
                    armQuiet();
                  }
                });
              }
            );
            // 超时兜底：无新消息时结束等待
            const timer = setTimeout(() => {
              finish(done);
            }, TAIL_TIMEOUT_MS);
          }
        );
      } finally {
        // 断开临时连接：unacked 消息 requeue，消息保留在队列可反复预览
        await disconnectTemp(temp);
      }
    },
    async publish(destination, body, headers, _key, destType?) {
      // stompit 1.0 的 send(headers, options) 只建帧、不写 body 也不 end()，SEND 帧永远不会发出
      // （第二参 body 被当作 streamOptions）——必须 sendString(headers, body) 才会真正发送。
      // 每次发送用独立临时连接：规避 stompit 1.0 心跳缺陷导致共享长连接被 broker 按 TTL 断开后
      // 写入失败；sendString 回调确认帧已写出再断开（DISCONNECT 帧排队在 SEND 之后，顺序不丢）。
      // topic 需 broker 专属前缀（Artemis jms.topic. / Classic /topic/）。
      // Artemis 2.44 裸名 SEND 默认广播语义且不自动建队列：队列不存在时消息被静默丢弃，
      // 表现为「发消息后拉取为空」——发送前先确保 ANYCAST 队列存在。
      const dest = stompDest(destination, destType, brokerType);
      if (!(await ensureQueueExists(cfg, destination, destType, brokerType))) {
        console.warn(
          `[mq:amq] publish 无法确认队列存在（${destination}）：消息可能被 broker 丢弃（Artemis 需先创建队列）`
        );
      }
      const temp = await connectTempStomp(cfg);
      try {
        const sendHeaders: Record<string, string> = { destination: dest };
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            // STOMP 保留字防护：自定义头覆盖 destination 会把消息发到错误目标，
            // 覆盖 content-length 会破坏帧结构（按小写比较，统一防御大小写变体）；
            // content-type 允许透传（消费端识别用）
            const lower = k.toLowerCase();
            if (lower === 'destination' || lower === 'content-length') continue;
            // header 名合法性：仅字母数字与 - _ .（冒号/空格/换行等会破坏 STOMP 帧结构，
            // 导致 broker 拒绝或连接断开）
            if (!/^[a-zA-Z0-9-_.]+$/.test(k)) continue;
            // header 值含控制字符（\r \n \0）同样会破坏帧结构（伪造额外 header）：跳过该 header
            const val = String(v);
            if (STOMP_CTRL_RE.test(val)) continue;
            sendHeaders[k] = val;
          }
        }
        await new Promise<void>((resolve, reject) => {
          temp.sendString(sendHeaders, body, {}, (err) => {
            if (err) reject(new Error(`发送失败：${err.message}`));
            else resolve();
          });
        });
      } finally {
        await disconnectTemp(temp);
      }
    },
    /** 新建队列/主题：走管理 API（Jolokia exec）；未配置管理端口时提示用发送消息自动创建 */
    async createQueue(name, opts) {
      const destType = opts?.destType === 'topic' ? 'topic' : 'queue';
      try {
        await jolokiaCreateQueue(cfg, name, destType);
      } catch (error) {
        console.error(`[mq:amq] createQueue 失败（${name}）：${messageOf(error)}`);
        throw error;
      }
    },
    /** 删除队列：走管理 API（Jolokia exec destroyQueue / removeQueue） */
    async deleteQueue(name) {
      try {
        await jolokiaDeleteQueue(cfg, name);
      } catch (error) {
        console.error(`[mq:amq] deleteQueue 失败（${name}）：${messageOf(error)}`);
        throw error;
      }
    },
    /** 清空队列消息：走管理 API（Jolokia exec removeAllMessages / purgeQueue） */
    async purge(name) {
      try {
        await jolokiaPurgeQueue(cfg, name);
      } catch (error) {
        console.error(`[mq:amq] purge 失败（${name}）：${messageOf(error)}`);
        throw error;
      }
    },
    /** 删除单条消息（内容匹配）：Jolokia browse + removeMessage（Artemis；Classic 暂不支持） */
    async deleteMessage(destination, body) {
      const adminPort = cfg.adminPort;
      if (!adminPort || adminPort <= 0) {
        throw new Error('删除单条消息需要管理端口：可在连接配置中填写管理端口（默认 8161）');
      }
      try {
        return await jolokiaDeleteMessage(cfg, destination, body);
      } catch (error) {
        console.error(`[mq:amq] deleteMessage 失败（${destination}）：${messageOf(error)}`);
        throw error;
      }
    }
  };
  return driver;
}
