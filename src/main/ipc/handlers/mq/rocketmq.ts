import type * as RocketmqClient from 'rocketmq-client-nodejs';
import {
  ROCKETMQ_DEFAULT_CONSUMER_GROUP,
  type MqConnectionConfig,
  type MqMessage
} from '@shared/types';
import { detectJsonFormat } from '@shared/utils';
import {
  createTailByteBudget,
  loadMqDriver,
  resolveSecret,
  safeString,
  type MqDriver
} from './util';

// ── RocketMQ（rocketmq-client-nodejs，gRPC 协议，仅支持 5.x proxy） ──────────

/**
 * 连通性探测主题：Producer.startup 在 topics 为空时不做任何网络校验（路由更新直接跳过、
 * 不等待服务端 Settings），此处显式探测一个路由。探测名大概率不存在 → 服务端返回
 * NOT_FOUND —— 这本身就证明 gRPC 链路与 proxy 存活，视为连接成功；
 * 网络级失败（UNAVAILABLE / UNIMPLEMENTED 等）照常抛出，由 friendlyMqError 映射。
 */
const ROCKETMQ_PROBE_TOPIC = 'yolen-connectivity-probe';

/**
 * Producer 路由探测所需的最小结构：getRouteData / topics 均为 protected 成员，
 * 经此窄接口调用（不用 any，类型面收敛到实际用到的两个成员）。
 */
interface RouteProber {
  getRouteData(topic: string): Promise<unknown>;
  /** topics 是 30s 定时路由刷新的遍历来源（protected readonly Set） */
  topics: Set<string>;
}

/**
 * 静默日志器：官方客户端默认 egg-logger 直写 stdout（每次路由刷新/心跳都打日志），
 * YoLen 主进程日志会被淹没；error 保留便于排查驱动内部异常。
 */
const silentLogger = {
  info(): void {},
  warn(): void {},
  error(...args: unknown[]): void {
    console.error('[mq:rocketmq]', ...args);
  },
  debug(): void {}
};

/** 连接基础选项（Producer / SimpleConsumer 共用；凭据密文在此解密，不留明文副本） */
function buildBaseOptions(cfg: MqConnectionConfig): RocketmqClient.BaseClientOptions {
  return {
    endpoints: `${cfg.host}:${cfg.port}`,
    // namespace：非独立部署的 RocketMQ 5.x 恒为空串（与官方示例一致）
    namespace: '',
    // TLS：勾选后走 grpc-js createSsl()（系统信任链；自定义 CA 驱动不支持，入口校验已拦截）
    sslEnabled: cfg.ssl === true,
    requestTimeout: 3_000,
    logger: silentLogger,
    // 用户名填写时启用 ACL 认证（accessKey=用户名，accessSecret=密码，支持 enc: 密文主进程解密）
    ...(cfg.user
      ? {
          sessionCredentials: {
            accessKey: cfg.user,
            accessSecret: resolveSecret(cfg.password || '')
          }
        }
      : {})
  };
}

/** 消息视图映射所需的最小结构（MessageView 的结构子集，纯函数便于单测） */
interface RocketMessageViewLike {
  messageId: string;
  body: Buffer;
  keys: string[];
  tag?: string;
  bornTimestamp?: Date;
  decodeTimestamp: Date;
  properties: Map<string, string>;
}

/**
 * MessageView → MqMessage（纯函数）。
 * tag 与自定义属性都放进 headers 展示：tag 用保留键 TAG（发送端约定同名键提取，见 splitTagHeader），
 * key 合并为逗号分隔（RocketMQ keys 是数组，UI 的 key 是单值）。
 */
export function messageViewToMqMessage(view: RocketMessageViewLike): MqMessage {
  const body = view.body.toString('utf8');
  const headers: Record<string, string> = {};
  if (view.tag) headers['TAG'] = view.tag;
  for (const [k, v] of view.properties) {
    if (k.toLowerCase() === 'tag') continue; // 服务端可能把 tag 冗余进 properties，避免重复展示
    headers[k] = v;
  }
  return {
    id: view.messageId,
    body,
    format: detectJsonFormat(body),
    key: view.keys.length > 0 ? view.keys.join(',') : undefined,
    timestamp: (view.bornTimestamp ?? view.decodeTimestamp).getTime(),
    headers: Object.keys(headers).length > 0 ? headers : undefined
  };
}

/**
 * 发送端 headers 拆分（纯函数）：键为 tag（不区分大小写）的头提取为真正的消息 Tag，
 * 其余进入消息属性 properties —— RocketMQ 的 Tag 是一等公民（消费过滤用），
 * 混进 properties 会让 TAG 过滤失效。多个 tag 键取最后一个。
 */
export function splitTagHeader(headers?: Record<string, string>): {
  tag?: string;
  properties?: Map<string, string>;
} {
  if (!headers) return {};
  let tag: string | undefined;
  const properties = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'tag') tag = v;
    else properties.set(k, v);
  }
  return {
    tag,
    properties: properties.size > 0 ? properties : undefined
  };
}

// onClose 不接收：gRPC 客户端无常驻 socket 断线事件可监听（与 Kafka 同），
// 断线由后续操作报错反馈；调用方（service.ts）因此也不传

export async function connectRocketMq(cfg: MqConnectionConfig): Promise<MqDriver> {
  const { Producer, SimpleConsumer, NotFoundException } = loadMqDriver(
    'rocketmq'
  ) as typeof RocketmqClient;
  const baseOptions = buildBaseOptions(cfg);
  // Producer 常驻（收发共用）：startup 开启心跳与路由定时刷新，send 直接复用路由缓存。
  // startup 失败必须就地 shutdown：构造函数已创建 logger（文件句柄由 shutdown 关闭）与
  // gRPC 通道，不回收则反复「测试连接」失败会累积句柄（同下方探测失败的清理对称）
  const producer = new Producer(baseOptions);
  try {
    await producer.startup();
  } catch (error) {
    void producer.shutdown().catch(() => {});
    throw error;
  }
  const prober = producer as unknown as RouteProber;
  // 探测是否「成功拿到了路由」。只有失败（主题不存在）时集合里那条才是本次探测临时塞进去的幻影
  let routeResolved = false;
  try {
    await prober.getRouteData(ROCKETMQ_PROBE_TOPIC);
    routeResolved = true;
  } catch (error) {
    // NOT_FOUND = 服务端正常应答，链路已验证（探测主题本就不预期存在）
    if (!(error instanceof NotFoundException)) {
      void producer.shutdown().catch(() => {});
      throw error;
    }
  } finally {
    // 仅在探测失败时摘除探测主题：那次 getRouteData 会把一个**不存在**的主题塞进 topics，
    // 留下会让 30s 定时路由刷新反复查询它，每次都打一条 error 日志（长连接挂一天 = 2880 条噪音）。
    // 若探测成功，说明 broker 上确实存在同名主题（用户自定义），此时必须保留它的路由刷新，
    // 否则该主题的路由会停在旧快照上（发送可能走已下线的 broker）。
    if (!routeResolved) prober.topics.delete(ROCKETMQ_PROBE_TOPIC);
  }

  const driver: MqDriver = {
    async close() {
      await producer.shutdown();
    },
    /**
     * gRPC 协议无「列出主题」的 RPC（仅 RabbitMQ/Kafka 的管理面有）：
     * 明确降级为手工输入主题名（与 ActiveMQ 未配管理端口同路径）。
     */
    async listDestinations() {
      return {
        destinations: [],
        // 实测（5.5.0）：即使 broker 开了 autoCreateTopicEnable，gRPC 客户端也无法自动创建
        // 主题/消费组，收发前需在服务端预建（mqadmin / Dashboard / 控制台）
        error:
          'RocketMQ gRPC 客户端不支持列出主题，请直接在下方输入主题名收发（主题与消费组需已在服务端预建，gRPC 无法自动创建）'
      };
    },
    /**
     * 拉取消息：以 SimpleConsumer（可配置消费组，默认 yolen-preview 专用预览组）拉取后立即 ack。
     * 专用组不与业务消费组共享位点，ack 不影响业务消费；消息按 broker 保留策略留存。
     * 注意：单次 receive 只从轮询到的一个队列拉取（客户端实现），多队列主题可能拿不满 count ——
     * 预览语义下可接受（与 ActiveMQ 订阅式拉取同定位）。
     */
    async tail(destination, count) {
      return (await driver.tailWithLimit?.(destination, count))?.messages ?? [];
    },
    async tailWithLimit(destination, count) {
      const consumer = new SimpleConsumer({
        ...baseOptions,
        consumerGroup: cfg.consumerGroup?.trim() || ROCKETMQ_DEFAULT_CONSUMER_GROUP,
        subscriptions: new Map([[destination, '*']]),
        // 长轮询等待窗口：必须小于 withMqTimeout 的 10s 兜底（3s 等待 + startup 往返）
        awaitDuration: 3_000
      });
      try {
        await consumer.startup();
        const views = await consumer.receive(count);
        // 拉完即 ack：避免消息在预览组内反复投递累计重试次数（未 ack 消息会走重试/DLQ 通道）
        await Promise.allSettled(views.map((v) => consumer.ack(v)));
        const budget = createTailByteBudget();
        const messages: MqMessage[] = [];
        for (const view of views) {
          const item = messageViewToMqMessage(view);
          if (!budget.push(item)) break;
          messages.push(item);
        }
        return { messages, truncated: budget.truncated };
      } finally {
        // 断开临时消费者：清理遥测会话与定时器（close 失败不掩盖主流程错误）
        try {
          await consumer.shutdown();
        } catch (error) {
          console.error(
            `[mq:rocketmq] tail 断开失败（${destination}）：${safeString(error) ?? '未知原因'}`
          );
        }
      }
    },
    /**
     * 发送消息：key → keys（数组），头 tag → 消息 Tag，其余头 → 消息属性；
     * delayMs > 0 时转 deliveryTimestamp 定时消息（broker 到点投递，5.x 定时消息无等级限制）
     */
    async publish(destination, body, headers, key, _destType, _persist, delayMs) {
      const { tag, properties } = splitTagHeader(headers);
      await producer.send({
        topic: destination,
        body: Buffer.from(body, 'utf8'),
        ...(tag ? { tag } : {}),
        ...(key ? { keys: [key] } : {}),
        ...(properties ? { properties } : {}),
        ...(delayMs && delayMs > 0 ? { deliveryTimestamp: new Date(Date.now() + delayMs) } : {})
      });
    }
    // createQueue / deleteQueue：gRPC 客户端无管理 RPC，handler 层统一提示不支持
  };
  return driver;
}
