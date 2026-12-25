import type { TlsConfigFields } from './tls';

/** 消息队列类型 */
export type MqKind = 'rabbitmq' | 'kafka' | 'activemq' | 'rocketmq' | 'pulsar';

/** 消息队列类型元数据（连接表单 / 驱动 / 默认端口，主进程与渲染层共用） */
export interface MqKindMeta {
  kind: MqKind;
  /** 显示名（连接卡片 / 默认连接名） */
  label: string;
  /** 默认端口 */
  defaultPort: number;
  /** 是否需要驱动（MQ 驱动按需加载统一管理） */
  needsDriver: boolean;
  /** 是否需要用户名 */
  needsUser: boolean;
  /** 是否需要密码 */
  needsPassword: boolean;
  /** 用户名输入占位符 */
  userPlaceholder: string;
  /** 默认连接名 */
  namePlaceholder: string;
  /** 连接卡片描述 */
  description: string;
  /** 是否已可用（RocketMQ 暂无可用纯 JS 驱动，标注开发中） */
  available: boolean;
  /** 不可用原因（available 为 false 时在表单中提示） */
  unavailableReason?: string;
}

/** 全部支持类型（RabbitMQ → Kafka → ActiveMQ → RocketMQ → Pulsar；Pulsar 无纯 JS 驱动，占位） */
export const MQ_KINDS: MqKindMeta[] = [
  {
    kind: 'rabbitmq',
    label: 'RabbitMQ',
    defaultPort: 5672,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'guest',
    namePlaceholder: 'RabbitMQ 连接',
    description: '端口 5672（AMQP）',
    available: true
  },
  {
    kind: 'kafka',
    label: 'Kafka',
    defaultPort: 9092,
    needsDriver: true,
    // 用户名/密码可选：留空为无认证（PLAINTEXT），填写后启用 SASL/PLAIN（托管 Kafka 如 Confluent Cloud 必填）
    needsUser: true,
    needsPassword: true,
    userPlaceholder: '（可选）',
    namePlaceholder: 'Kafka 连接',
    description: '端口 9092（broker）',
    available: true
  },
  {
    kind: 'activemq',
    label: 'ActiveMQ Artemis',
    defaultPort: 61613,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'artemis',
    namePlaceholder: 'Artemis 连接',
    description: '端口 61613（STOMP，ActiveMQ Artemis）',
    available: true
  },
  {
    kind: 'rocketmq',
    label: 'RocketMQ',
    // gRPC Proxy 端点（官方 Node 客户端只支持 5.x proxy 的 gRPC 协议，非 4.x NameServer remoting）
    defaultPort: 8081,
    needsDriver: true,
    // 用户名/密码可选：留空为无认证，填写后启用 ACL（sessionCredentials accessKey/accessSecret）
    needsUser: true,
    needsPassword: true,
    userPlaceholder: '（可选）AccessKey',
    namePlaceholder: 'RocketMQ 连接',
    description: '端口 8081（gRPC Proxy，RocketMQ 5.x）',
    available: true
  },
  {
    kind: 'pulsar',
    label: 'Pulsar',
    defaultPort: 6650,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: '（可选）',
    namePlaceholder: 'Pulsar 连接',
    description: '端口 6650（broker）',
    available: false,
    unavailableReason: 'Apache Pulsar 官方 Node 客户端为 C++ 原生绑定，暂无可用纯 JS 驱动，开发中。'
  }
];

/** 按类型取元数据（未匹配回退第一个） */
export function mqKindMeta(kind: MqKind): MqKindMeta {
  return MQ_KINDS.find((k) => k.kind === kind) ?? MQ_KINDS[0];
}

/**
 * Kafka SASL 认证机制（kafkajs 原生支持，无额外依赖）。
 * - plain：SASL/PLAIN，凭据以明文随握手发送；企业集群多已禁用（安全基线要求）
 * - scram-sha-256 / scram-sha-512：SASL/SCRAM，挑战-响应式，凭据不落网明文，生产推荐
 */
export type KafkaSaslMechanism = 'plain' | 'scram-sha-256' | 'scram-sha-512';

/** SASL 机制选项（连接表单下拉与校验白名单的单一事实源） */
export const KAFKA_SASL_MECHANISMS: Array<{ value: KafkaSaslMechanism; label: string }> = [
  { value: 'plain', label: 'PLAIN' },
  { value: 'scram-sha-256', label: 'SCRAM-SHA-256' },
  { value: 'scram-sha-512', label: 'SCRAM-SHA-512' }
];

/** SASL 机制白名单判定（未设置 = 合法，回退 plain） */
export function isKafkaSaslMechanism(value: unknown): value is KafkaSaslMechanism {
  return KAFKA_SASL_MECHANISMS.some((m) => m.value === value);
}

/**
 * SASL 机制归一（纯函数）：未设置（旧配置无该字段）或白名单外的值一律回退 plain，
 * 与 kafkajs 的隐含默认一致，保证既有连接配置行为不变；
 * 绝不把未校验的字符串原样塞进驱动。
 */
export function normalizeKafkaSaslMechanism(value: unknown): KafkaSaslMechanism {
  return isKafkaSaslMechanism(value) ? value : 'plain';
}

/** 消息队列连接配置（可保存到本地） */
export interface MqConnectionConfig extends TlsConfigFields {
  id: string;
  name: string;
  kind: MqKind;
  host: string;
  port: number;
  user: string;
  password: string;
  /** RabbitMQ vhost（默认 /）；其余类型忽略 */
  vhost?: string;
  /**
   * Kafka SASL 认证机制（仅 kafka 生效）。
   * 未设置时回退 plain（兼容旧配置）；企业集群普遍禁用 PLAIN，需选 SCRAM。
   */
  saslMechanism?: KafkaSaslMechanism;
  /** 启用 TLS：RabbitMQ 走 amqps + Management https（默认 5671→15671）；Kafka 走 SSL 监听（SASL_SSL 端口）；其余类型忽略 */
  ssl?: boolean;
  /** ActiveMQ 管理 API（Jolokia，HTTP 控制台）端口，用于自动列出队列；
   *  STOMP 协议本身无列表能力，未配置/留空时降级为手工输入队列名；仅 activemq 类型生效 */
  adminPort?: number;
  /** ActiveMQ Jolokia 完整路径（可选，如 /console/jolokia 或 /jolokia）。
   *  留空时按部署形态自动探测常见端点；自定义部署（context path 非默认）时可手工指定 */
  adminPath?: string;
  /** ActiveMQ 管理 API 使用 HTTPS（Jolokia 控制台启用 TLS 时勾选，默认 HTTP） */
  adminSsl?: boolean;
  /**
   * RocketMQ 消费组（仅 rocketmq 生效；拉取消息时以 SimpleConsumer 消费，
   * 默认 yolen-preview —— 专用预览组，不与业务消费组混用位点）。
   * ACL 受限集群需填入已授权的消费组名。
   */
  consumerGroup?: string;
  /** 所属侧栏分组 id（未设置 = 「未分组」；旧配置无该字段，按未分组展示） */
  groupId?: string;
}

/** RocketMQ 预览消费组默认名（拉取消息专用，与业务消费组隔离） */
export const ROCKETMQ_DEFAULT_CONSUMER_GROUP = 'yolen-preview';

/** 连接测试 / 建立连接的结果 */
export interface MqConnectResult {
  ok: boolean;
  /** 连接错误信息（ok 为 false 时） */
  error?: string;
}

/** 交换机种类（RabbitMQ exchange type） */
export type MqExchangeType = 'direct' | 'fanout' | 'topic' | 'headers';

/** 队列 / 主题 / 交换机（统一抽象） */
export interface MqDestination {
  name: string;
  /** queue = 队列 / topic = 主题 / exchange = 交换机 */
  type: 'queue' | 'topic' | 'exchange';
  /** 交换机种类（type 为 exchange 时由 broker 提供，如 direct/topic/fanout/headers） */
  exchangeType?: MqExchangeType | string;
  /** 待消费消息数（broker 可提供时） */
  messageCount?: number;
  /** 消费者数 */
  consumerCount?: number;
  /** 死信交换机（队列的 x-dead-letter-exchange 参数；有值时该队列为死信队列的源） */
  dlq?: string;
  /** 死信路由键（队列的 x-dead-letter-routing-key 参数） */
  dlqRoutingKey?: string;
  /** 死信来源交换机列表（绑定到这些交换机接收死信；有值时该队列为死信队列） */
  dlqFrom?: string[];
}

/** 单条消息（拉取 / 发送共用） */
export interface MqMessage {
  /** broker 侧消息 id（如有） */
  id?: string;
  /** 消息体（文本） */
  body: string;
  /** 发送时间戳（ms，broker 可提供时） */
  timestamp?: number;
  /** 消息键（Kafka key / RabbitMQ routing key） */
  key?: string;
  /** 自定义头 */
  headers?: Record<string, string>;
  /** 消息体展示格式（自动探测） */
  format?: 'json' | 'text';
}

/** 拉取最近消息的结果 */
export interface MqTailResult {
  ok: boolean;
  messages: MqMessage[];
  error?: string;
  /** 消息体累计字节达到上限：结果已截断，UI 需提示而非当作完整结果 */
  truncated?: boolean;
}

/** 发送消息的结果 */
export interface MqPublishResult {
  ok: boolean;
  error?: string;
}

/** 删除单条消息的结果 */
export interface MqDeleteResult {
  ok: boolean;
  /** 是否真的删除了匹配的消息（false 表示队列中未找到） */
  deleted: boolean;
  error?: string;
}

/** 交换机绑定（队列 → 交换机） */
export interface MqBinding {
  /** 源交换机名 */
  exchange: string;
  /** 目标队列名 */
  queue: string;
  /** 路由键 */
  routingKey: string;
}

/** MQ 主进程推送事件（连接被服务端断开 / 心跳超时等，渲染层据此刷新连接状态） */
export interface MqEvent {
  connectionId: string;
  /** closed：连接已断开 */
  type: 'closed';
  time: number;
}

/** 消费组概览（仅 Kafka） */
export interface MqConsumerGroup {
  groupId: string;
  /** 组状态（Stable / Empty / PreparingRebalance… 原样透出，不翻译以免丢失信息） */
  state: string;
  /** 协议类型（consumer / connect…） */
  protocolType: string;
  /** 成员数 */
  members: number;
  /** 该组订阅的主题 */
  topics: string[];
}

/** 单个分区的消费位点与堆积（仅 Kafka） */
export interface MqPartitionLag {
  topic: string;
  partition: number;
  /** 已提交位点（null = 该分区无提交） */
  currentOffset: number | null;
  /** 分区末端位点（下一条待写入的位置） */
  logEndOffset: number;
  /** 堆积量 = 末端位点 - 已提交位点（无提交时按末端位点计） */
  lag: number;
}

/** 消费组成员（仅 Kafka） */
export interface MqConsumerGroupMember {
  memberId: string;
  clientId: string;
  clientHost: string;
  /** 分配到的分区（形如 topic-0） */
  assignments: string[];
}

/** 消费组详情（仅 Kafka） */
export interface MqConsumerGroupDetail {
  groupId: string;
  state: string;
  members: MqConsumerGroupMember[];
  partitions: MqPartitionLag[];
  /** 合计堆积量 */
  totalLag: number;
}

/** 位点重置模式：earliest=重置到最早；latest=跳到最新；offset=指定偏移 */
export type MqOffsetResetMode = 'earliest' | 'latest' | 'offset';

/** 位点重置结果（仅 Kafka） */
export interface MqResetOffsetsResult {
  ok: boolean;
  /** 受影响的分区数 */
  partitions?: number;
  error?: string;
}

/** 指标色调：正常 / 需注意 / 危险（UI 据此着色，判定在主进程做，渲染层不重复规则） */
export type MqMetricTone = 'normal' | 'warn' | 'danger';

/** 单个监控指标（值已在主进程格式化，渲染层直出，避免两端重复实现单位换算） */
export interface MqMetric {
  label: string;
  value: string;
  /** 悬浮说明：指标含义与数据来源 */
  hint?: string;
  tone?: MqMetricTone;
}

/** 指标分组（集群 / 资源 / 吞吐…），UI 按组卡片渲染 */
export interface MqMetricsGroup {
  title: string;
  metrics: MqMetric[];
}

/**
 * MQ 监控指标快照。
 * 各类型的可观测能力差异极大（RabbitMQ 有完整 Management API，RocketMQ gRPC 客户端
 * 完全没有管理面），因此用「能给的给全 + note 说明缺什么」而不是统一成空面板——
 * 用户需要知道「这条链路压根取不到指标」，而不是误以为 broker 正常无数据。
 */
export interface MqMetricsSnapshot {
  ok: boolean;
  /** 采集时间戳（ms） */
  time?: number;
  groups?: MqMetricsGroup[];
  /** 能力说明：该类型缺哪些指标、为什么缺、替代查看方式 */
  note?: string;
  error?: string;
}
