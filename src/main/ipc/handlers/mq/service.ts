import type { WebContents } from 'electron';
import type { MqConnectResult, MqConnectionConfig } from '@shared/types';
import {
  bindConnectionOwner,
  broadcastMqConnectedIds,
  connections,
  friendlyMqError,
  handleMqClosed,
  registerConnectionKind,
  unregisterConnectionKind,
  withMqConnectTimeout,
  withMqTimeout,
  type MqDriver
} from './util';
import { connectActiveMq } from './activemq';
import { connectKafka } from './kafka';
import { connectRabbit } from './rabbit';
import { connectRocketMq } from './rocketmq';

// ── 连接生命周期 ─────────────────────────────────────────────────────

/**
 * 按 cfg.kind 分派到具体驱动建连。Pulsar 无纯 JS 驱动，直接抛错。
 * @param cfg 连接配置，kind 决定分派目标（密码可为 enc: 密文，由各驱动自行解密）
 * @param onClose 连接被动断开时的回调（主动 disconnect 不触发），供 connectMq 清理登记
 * @returns 已就绪的驱动实例
 */
export async function buildDriver(
  cfg: MqConnectionConfig,
  onClose?: () => void
): Promise<MqDriver> {
  switch (cfg.kind) {
    case 'rabbitmq':
      return connectRabbit(cfg, onClose);
    case 'kafka':
      return connectKafka(cfg);
    case 'activemq':
      return connectActiveMq(cfg, onClose);
    case 'rocketmq':
      return connectRocketMq(cfg);
    case 'pulsar':
      throw new Error('Apache Pulsar 暂无可用纯 JS 驱动，开发中。');
    default:
      // 防御：非法 kind（含 undefined）直接拒绝，防止 undefined 驱动混入连接池
      throw new Error(`不支持的连接类型: ${String(cfg?.kind)}`);
  }
}

export async function testMqConnection(cfg: MqConnectionConfig): Promise<MqConnectResult> {
  try {
    // 连接建立（amqp/stompit connect 无默认超时，网络黑洞时可能永久挂起）与关闭都包超时兜底；
    // 超时后迟到的 driver 必须就地关闭，否则 socket / 心跳定时器无人回收
    const driver = await withMqConnectTimeout(
      () => buildDriver(cfg),
      '连接测试超时：主机不可达或端口未开放',
      (late) => {
        void withMqTimeout(() => late.close(), '关闭迟到连接超时').catch(() => undefined);
      }
    );
    await withMqTimeout(() => driver.close(), '连接关闭超时');
    return { ok: true };
  } catch (error) {
    // 人性化错误提示：连接拒绝/超时/认证失败等映射为可操作中文说明（connect 阶段，
    // 超时类错误指向主机/网络问题）
    return { ok: false, error: friendlyMqError(error, cfg.kind, 'connect') ?? '连接失败' };
  }
}

/**
 * 建立连接并登记归属。
 * owner 为发起本次连接的渲染上下文：上下文在退出/刷新后失效时，主进程据此回收连接
 * （MQ 长连接不随窗口销毁释放，此前只挂 before-quit 清理）。
 *
 * in-flight 去重：并发同 id 建连复用同一建立过程（与 db/util.ts 的 connecting 同模式）。
 * 没有去重时 A 在 buildDriver await 中、B 的 disconnectMq 空操作，两者各建一条连接，
 * 后写者覆盖 map 后先建的那条（socket + keepalive）永远无人 close。
 */
const connectingMq = new Map<string, Promise<void>>();

/**
 * 建连期间的断开请求：disconnectMq 落在 buildDriver await 中时 connections 里还没有
 * 该 id，disconnect 是空操作，建连完成后连接照常入池（断开被静默吞掉）。
 * 此处登记意图，connectMq 入池后检查并立即回收。
 */
const disconnectWhileMqConnecting = new Set<string>();

/**
 * 建立 MQ 连接（同 id 并发去重；已存在连接先断开再重连）。
 * @param cfg 连接配置，id 用作连接池键
 * @param owner 发起连接的渲染上下文，用于上下文失效时按归属回收
 * @returns 建连结果；失败返回 { ok:false, error }，不抛异常
 */
export async function connectMq(
  cfg: MqConnectionConfig,
  owner?: WebContents
): Promise<MqConnectResult> {
  let inflight = connectingMq.get(cfg.id);
  if (!inflight) {
    inflight = (async () => {
      try {
        // 本次是新的建连意图：清掉历史断开意向（上一次建连期间断开失败遗留的登记）
        disconnectWhileMqConnecting.delete(cfg.id);
        await disconnectMq(cfg.id); // 已存在连接先断开（重新连接）
        const driver = await withMqConnectTimeout(
          (signal) =>
            buildDriver(cfg, () => {
              // 建连已超时：迟到的连接从未入池，其关闭不得误删同 id 的新连接
              if (!signal.aborted) handleMqClosed(cfg.id, cfg.name);
            }),
          '连接超时：主机不可达或端口未开放',
          (late) => {
            void withMqTimeout(() => late.close(), '关闭迟到连接超时').catch(() => undefined);
          }
        );
        connections.set(cfg.id, driver);
        // 操作期错误映射依赖 kind：建连成功即登记（断开/断线/失败三处都有对应清理）
        registerConnectionKind(cfg.id, cfg.kind);
        // 连接池变化广播：多连接可同时在线，侧栏状态点据此镜像
        broadcastMqConnectedIds();
        // 建连期间用户已请求断开：入池后立即回收（否则断开请求被静默吞掉）
        if (disconnectWhileMqConnecting.has(cfg.id)) {
          disconnectWhileMqConnecting.delete(cfg.id);
          await disconnectMq(cfg.id);
          throw new Error('连接建立期间收到断开请求，连接已关闭');
        }
      } catch (error) {
        // 连接失败不留半死连接（可能与并发登记的旧连接并发删除，delete 幂等无害）
        connections.delete(cfg.id);
        unregisterConnectionKind(cfg.id);
        bindConnectionOwner(cfg.id, undefined);
        throw error;
      }
    })();
    connectingMq.set(cfg.id, inflight);
    // 派生 promise 的 rejection 必须自接（同 db/index.ts）：`.finally()` 返回新 promise，
    // 其 unhandledRejection 会被全局兜底计为崩溃，60s 内 3 次建连失败 = app.exit(1)
    inflight
      .then(
        () => {},
        () => {}
      )
      .finally(() => connectingMq.delete(cfg.id));
  }
  try {
    await inflight;
  } catch (error) {
    // 人性化错误提示：连接拒绝/超时/认证失败等映射为可操作中文说明（connect 阶段）
    return { ok: false, error: friendlyMqError(error, cfg.kind, 'connect') ?? '连接失败' };
  }
  // 归属改记为本次发起方：同一 id 被别的窗口复用时，回收要跟着新的持有者走
  bindConnectionOwner(cfg.id, owner);
  if (owner?.isDestroyed()) {
    // 建连期间窗口已关闭：立即回收，不留无人认领的连接
    await disconnectMq(cfg.id);
    return { ok: false, error: '窗口已关闭，连接已取消' };
  }
  return { ok: true };
}

export async function disconnectMq(id: string): Promise<void> {
  const driver = connections.get(id);
  if (!driver) {
    // 建连进行中收到断开：登记意图（见 disconnectWhileMqConnecting 注释）
    if (connectingMq.has(id)) disconnectWhileMqConnecting.add(id);
    return;
  }
  disconnectWhileMqConnecting.delete(id);
  connections.delete(id);
  unregisterConnectionKind(id);
  bindConnectionOwner(id, undefined);
  // 连接池变化广播（断开后侧栏状态点立即回离线，不必等渲染层自行推断）
  broadcastMqConnectedIds();
  try {
    // 半死连接的 close() 可能挂起（amqplib conn.close 等待服务器响应），超时兜底不阻塞
    await withMqTimeout(() => driver.close(), '关闭连接超时');
  } catch {
    // 关闭失败不阻塞
  }
}
