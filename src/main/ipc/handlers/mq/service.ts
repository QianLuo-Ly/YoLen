import type { MqConnectResult, MqConnectionConfig } from '@shared/types';
import { connections, friendlyMqError, handleMqClosed, withMqTimeout, type MqDriver } from './util';
import { connectActiveMq } from './activemq';
import { connectKafka } from './kafka';
import { connectRabbit } from './rabbit';

// ── 连接生命周期 ─────────────────────────────────────────────────────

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
      throw new Error('RocketMQ 暂无可用纯 JS 驱动，开发中。');
    case 'pulsar':
      throw new Error('Apache Pulsar 暂无可用纯 JS 驱动，开发中。');
    default:
      // 防御：非法 kind（含 undefined）直接拒绝，防止 undefined 驱动混入连接池
      throw new Error(`不支持的连接类型: ${String(cfg?.kind)}`);
  }
}

export async function testMqConnection(cfg: MqConnectionConfig): Promise<MqConnectResult> {
  try {
    // 连接建立（amqp/stompit connect 无默认超时，网络黑洞时可能永久挂起）与关闭都包超时兜底
    const driver = await withMqTimeout(
      () => buildDriver(cfg),
      '连接测试超时：主机不可达或端口未开放'
    );
    await withMqTimeout(() => driver.close(), '连接关闭超时');
    return { ok: true };
  } catch (error) {
    // 人性化错误提示：连接拒绝/超时/认证失败等映射为可操作中文说明（connect 阶段，
    // 超时类错误指向主机/网络问题）
    return { ok: false, error: friendlyMqError(error, cfg.kind, 'connect') ?? '连接失败' };
  }
}

export async function connectMq(cfg: MqConnectionConfig): Promise<MqConnectResult> {
  try {
    await disconnectMq(cfg.id); // 已存在连接先断开（重新连接）
    const driver = await withMqTimeout(
      () => buildDriver(cfg, () => handleMqClosed(cfg.id, cfg.name)),
      '连接超时：主机不可达或端口未开放'
    );
    connections.set(cfg.id, driver);
    return { ok: true };
  } catch (error) {
    // 人性化错误提示：连接拒绝/超时/认证失败等映射为可操作中文说明（connect 阶段）
    return { ok: false, error: friendlyMqError(error, cfg.kind, 'connect') ?? '连接失败' };
  }
}

export async function disconnectMq(id: string): Promise<void> {
  const driver = connections.get(id);
  if (!driver) return;
  connections.delete(id);
  try {
    // 半死连接的 close() 可能挂起（amqplib conn.close 等待服务器响应），超时兜底不阻塞
    await withMqTimeout(() => driver.close(), '关闭连接超时');
  } catch {
    // 关闭失败不阻塞
  }
}
