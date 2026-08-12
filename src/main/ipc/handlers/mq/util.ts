import { BrowserWindow, safeStorage } from 'electron';
import { MQ_DRIVERS } from '../../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../../drivers/install';
import { loadDriverModule } from '../../../drivers/loader';
import { ENC_PREFIX } from '@shared/utils';
import {
  IpcChannels,
  type MqBinding,
  type MqDestination,
  type MqEvent,
  type MqExchangeType,
  type MqKind,
  type MqMessage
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
export const connections = new Map<string, MqDriver>();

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
      timer = setTimeout(() => reject(new Error(fallbackError)), MQ_OP_TIMEOUT_MS);
    })
  ]).finally(() => {
    // 竞速已完成：清理定时器，避免高频操作下事件循环堆积滞留定时器
    if (timer) clearTimeout(timer);
  });
}

/** 连接断开（服务端关闭/心跳超时）：从池中移除并推送渲染层刷新「已连接」状态，杜绝假活 */
export function handleMqClosed(id: string, name?: string): void {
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
export async function ensureMqDriver(kind: MqKind): Promise<{ ok: boolean; error?: string }> {
  // 白名单校验：未知 kind 直接拒绝（MQ_DRIVERS 无该 key 时 ensureDriver(undefined) 会抛 TypeError）
  if (!(kind in MQ_DRIVERS)) return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
  if (kind === 'rocketmq') {
    return { ok: false, error: 'RocketMQ 暂无可用纯 JS 驱动（官方为 C++ 原生绑定），开发中。' };
  }
  return ensureDriver(MQ_DRIVERS[kind]);
}

/** 已安装驱动状态（供表单展示） */
export function listMqDrivers(): Array<{ kind: MqKind; installed: boolean }> {
  return (['rabbitmq', 'kafka', 'activemq', 'rocketmq'] as MqKind[]).map((kind) => ({
    kind,
    installed: kind === 'rocketmq' ? false : isDriverInstalled(MQ_DRIVERS[kind])
  }));
}

/** 加载驱动模块（未安装时抛出提示）；缓存 key 含 entry，避免入口变更后取到旧模块 */
/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
export function loadMqDriver(kind: MqKind): unknown {
  if (kind === 'rocketmq') {
    throw new Error('RocketMQ 暂无可用纯 JS 驱动（官方为 C++ 原生绑定）');
  }
  return loadDriverModule(MQ_DRIVERS[kind]);
}

/** 消息体展示格式自动探测 */
export function detectFormat(body: string): 'json' | 'text' {
  const t = body.trim();
  return t.startsWith('{') || t.startsWith('[') ? 'json' : 'text';
}

export function safeString(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  return String(v);
}

/** 解析凭据：加密存储的值（enc: 前缀）在主进程内解密，渲染层不接触明文 */
export function resolveSecret(value: string): string {
  if (value.startsWith(ENC_PREFIX)) {
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      throw new Error('凭据解密失败（系统密钥已变更？），请重新保存连接密码');
    }
  }
  return value;
}
/** 订阅等待新消息的窗口：必须小于 withMqTimeout 的 10s 兜底，让「无新消息」由内部超时收尾 */
export const TAIL_TIMEOUT_MS = 8_000;
