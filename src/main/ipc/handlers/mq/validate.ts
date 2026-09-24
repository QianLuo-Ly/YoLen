import { isKafkaSaslMechanism, MQ_KINDS, type MqKind } from '@shared/types';
import { checkTlsFields } from '../../tlsValidate';

/**
 * 消息队列 IPC 参数校验助手（AGENTS.md §5.2 五项：类型 / 长度 / 数值范围 / 白名单 / 结构）。
 * 约定：每个校验函数返回错误信息字符串（合法返回 null），handler 层按各自结果形状
 * 返回结构化 { ok: false, error }（与 db/validate.ts 同风格，不抛错）。
 * MQ 模块此前直接透传参数到驱动（对比 db 模块的 checkConnectConfig 缺口），
 * 本次按 §5.2 补齐：连接配置 / 目的地名 / 消息体 / 条数 / id 均在此拦截。
 */

/** 连接名 / 主机 / 用户名上限（对齐 §5.2 模板 253） */
const NAME_MAX = 253;
/** 连接 id 上限 */
const ID_MAX = 253;
/** 普通字符串上限（消息体：§5.1 速查普通字符串 1MB；与 Kafka 默认单条消息上限一致） */
const BODY_MAX = 1024 * 1024;
/** 密码上限（明文 1MB 的 base64 密文对应 1.4MB，对齐解密通道 SECRET_MAX_CHARS） */
const PASSWORD_MAX = 1_400_000;
/** 目的地名称上限（RabbitMQ AMQP shortstr ≤255；Kafka topic 249 由驱动内白名单再校验） */
const DEST_MAX = 255;
/** 拉取条数上限（对齐 mq/index.ts 既有钳制 1~500） */
const TAIL_COUNT_MAX = 500;

/** 名称类参数校验（非空 + 长度上限） */
export function checkName(value: unknown, field: string, max = NAME_MAX): string | null {
  if (typeof value !== 'string') return `${field}类型不合法`;
  if (!value.trim()) return `${field}不能为空`;
  if (value.length > max) return `${field}超长（上限 ${max} 字符）`;
  return null;
}

/** 连接 id 校验 */
export function checkId(value: unknown): string | null {
  return checkName(value, '连接 id', ID_MAX);
}

/** 端口校验（1-65535） */
export function checkPort(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '端口不合法';
  if (value < 1 || value > 65535) return '端口超出范围（1-65535）';
  return null;
}

/** 可选数值校验（undefined / null 合法；否则须为有限数字且在 [min, max]） */
export function checkOptionalNumber(
  value: unknown,
  field: string,
  min: number,
  max: number
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${field}不合法`;
  if (value < min || value > max) return `${field}超出范围（${min}-${max}）`;
  return null;
}

/** 可选字符串校验（undefined / null / 空串合法） */
export function checkOptionalString(value: unknown, field: string, max = NAME_MAX): string | null {
  if (value === undefined || value === null || value === '') return null;
  return checkName(value, field, max);
}

/** 消息体校验（类型 + 1MB 上限，§5.1 普通字符串上限） */
export function checkBody(value: unknown): string | null {
  if (typeof value !== 'string') return '消息体类型不合法';
  if (value.length > BODY_MAX) return `消息体超长（上限 ${BODY_MAX / 1024 / 1024}MB）`;
  return null;
}

/** 拉取条数校验（非空 + 1~500） */
export function checkTailCount(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '拉取条数不合法';
  if (value < 1 || value > TAIL_COUNT_MAX) return `拉取条数超出范围（1-${TAIL_COUNT_MAX}）`;
  return null;
}

/** 目的地（队列/主题/交换机）名称校验：非空 + 255 上限 */
export function checkDestName(value: unknown): string | null {
  return checkName(value, '目的地名称', DEST_MAX);
}

/** 是否为普通对象（非 null / 非数组） */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * MQ_CONNECT / MQ_TEST 连接配置校验（结构 + kind 白名单 + 字段类型/长度 + 端口范围）。
 * 字段按类型差异校验：RabbitMQ 额外 vhost / ssl；Kafka ssl；ActiveMQ adminPort/adminPath/adminSsl。
 */
export function checkConnectConfig(config: unknown): string | null {
  if (!isPlainObject(config)) return '连接配置不合法';
  const c = config as Record<string, unknown>;
  // 结构：id 必填
  const idError = checkId(c['id']);
  if (idError) return idError;
  // 白名单：kind 必须是已登记类型（MQ_KINDS 含 rocketmq / pulsar：类型合法，驱动层给「开发中」提示）
  if (typeof c['kind'] !== 'string' || !MQ_KINDS.some((k) => k.kind === c['kind'])) {
    return `不支持的消息队列类型：${String(c['kind'])}`;
  }
  // 名称（可为空串，保存时回退占位符）
  if (typeof c['name'] !== 'string' || c['name'].length > NAME_MAX) return '连接名不合法';
  // host / port（所有类型均有；SQLite 类文件型不适用于 MQ）
  if (typeof c['host'] !== 'string' || c['host'].length > NAME_MAX) return '主机不合法';
  const portError = checkPort(c['port']);
  if (portError) return portError;
  if (typeof c['user'] !== 'string' || c['user'].length > NAME_MAX) return '用户名不合法';
  // 密码（可为空；加密密文上限 1.4MB，对齐解密通道）
  if (typeof c['password'] !== 'string') return '密码类型不合法';
  if (c['password'].length > PASSWORD_MAX) return '密码超长';
  // 类型差异字段
  const kind = c['kind'] as MqKind;
  if (kind === 'rabbitmq') {
    const vhostErr = checkOptionalString(c['vhost'], 'VHost', NAME_MAX);
    if (vhostErr) return vhostErr;
  }
  if (kind === 'rabbitmq' || kind === 'kafka') {
    if (c['ssl'] !== undefined && typeof c['ssl'] !== 'boolean') return 'SSL 配置类型不合法';
  }
  if (kind === 'kafka') {
    // SASL 机制白名单（未设置合法 = 驱动侧回退 plain，兼容旧配置）
    const mechanism = c['saslMechanism'];
    if (mechanism !== undefined && mechanism !== null && !isKafkaSaslMechanism(mechanism)) {
      return `不支持的 SASL 机制：${String(mechanism)}`;
    }
  }
  // TLS 扩展字段（校验策略 + CA / 客户端证书 / 客户端私钥）：
  // RabbitMQ / Kafka / ActiveMQ 三种启用 TLS 的类型均适用，判定与其他模块共用同一份实现
  if (kind === 'rabbitmq' || kind === 'kafka' || kind === 'activemq') {
    const tlsError = checkTlsFields(c);
    if (tlsError) return tlsError;
  }
  if (kind === 'activemq') {
    const adminPortErr = checkOptionalNumber(c['adminPort'], '管理端口', 1, 65535);
    if (adminPortErr) return adminPortErr;
    const adminPathErr = checkOptionalString(c['adminPath'], '管理路径', 512);
    if (adminPathErr) return adminPathErr;
    if (c['adminSsl'] !== undefined && typeof c['adminSsl'] !== 'boolean') {
      return '管理 API SSL 配置类型不合法';
    }
  }
  return null;
}

/** 绑定参数校验：交换机名 / 队列名 / 路由键均须字符串（长度上限 DEST_MAX） */
export function checkBindingParams(
  exchange: unknown,
  queue: unknown,
  routingKey: unknown
): string | null {
  const err =
    checkName(exchange, '交换机名称', DEST_MAX) ??
    checkName(queue, '队列名称', DEST_MAX) ??
    (typeof routingKey !== 'string' || routingKey.length > DEST_MAX
      ? `路由键超长（上限 ${DEST_MAX} 字符）`
      : null);
  return err;
}
