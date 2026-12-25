import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { Client, ClientChannel } from 'ssh2';
import { startLocalForward } from '../../../net/portForward';
import { startSocks5Server } from '../../../net/socks5';
import type { SshForwardRule, SshForwardStatus, SshForwardType } from '@shared/types';

/**
 * SSH 端口转发的统一管理（-L / -R / -D）。
 *
 * 三种转发的**数据面**各不相同，但生命周期一致（启动 → 统计 → 停止 → 连接销毁时回收），
 * 因此这里用一个内部 ForwardEntry 把差异收敛掉：
 * - local：本机监听 + forwardOut（复用 net/portForward，与数据库隧道同一底座）
 * - remote：远端监听 + forwardIn + 'tcp connection' 回调
 * - dynamic：本机 SOCKS5 代理，每个 CONNECT 请求各自 forwardOut
 */

const FORWARD_TYPES: ReadonlySet<SshForwardType> = new Set(['local', 'remote', 'dynamic']);

/** 规则字段长度上限（与 IPC 校验保持一致） */
export const MAX_FORWARD_NAME_LEN = 64;
export const MAX_FORWARD_HOST_LEN = 255;

/** 内部转发句柄：抹平三种类型的差异 */
interface ForwardEntry {
  rule: SshForwardRule;
  port: number;
  connections: () => number;
  close: () => Promise<void>;
}

/** connId → (ruleId → entry)：按连接隔离，连接销毁时整组回收 */
const forwards = new Map<string, Map<string, ForwardEntry>>();

/**
 * 连接回收代际：closeForwardsOf 每执行一次自增。
 * startForward 在 `await createEntry` 期间条目尚未入表，此刻发生的连接销毁收不到本条目；
 * 建完后按代际失配丢弃，避免孤儿监听（本地端口/SOCKS5/remote forwardIn）挂在死 client 上。
 */
const connRecycleEpochs = new Map<string, number>();

/**
 * 校验端口转发规则（纯函数，供 IPC handler 与单测共用）。
 * 返回 null 表示合法，否则返回可读的错误信息。
 */
export function validateForwardRule(rule: unknown): string | null {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return '转发规则不合法';
  const r = rule as Partial<SshForwardRule>;

  if (typeof r.id !== 'string' || !r.id.trim() || r.id.length > 128) return '规则 id 不合法';
  if (typeof r.name !== 'string' || r.name.length > MAX_FORWARD_NAME_LEN) return '规则名过长';
  if (!FORWARD_TYPES.has(r.type as SshForwardType)) return '不支持的转发类型';

  const bindHost = r.bindHost ?? '';
  if (typeof bindHost !== 'string' || bindHost.length > MAX_FORWARD_HOST_LEN) {
    return '监听地址不合法';
  }
  if (typeof r.bindPort !== 'number' || !Number.isInteger(r.bindPort)) return '监听端口不合法';
  if (r.bindPort < 0 || r.bindPort > 65535) return '监听端口须在 0-65535 之间';
  // 只有 local / dynamic 支持由系统分配端口；remote 必须给定端口（远端无法替你选）
  if (r.type === 'remote' && r.bindPort === 0) return '远程转发必须指定监听端口';

  if (r.type === 'dynamic') return null; // 目标地址由 SOCKS5 请求动态指定

  const targetHost = r.targetHost ?? '';
  if (typeof targetHost !== 'string' || !targetHost.trim()) return '目标地址不能为空';
  if (targetHost.length > MAX_FORWARD_HOST_LEN) return '目标地址过长';
  if (typeof r.targetPort !== 'number' || !Number.isInteger(r.targetPort)) return '目标端口不合法';
  if (r.targetPort < 1 || r.targetPort > 65535) return '目标端口须在 1-65535 之间';

  return null;
}

/** 在 SSH 连接上打开一条到目标的双工流 */
function forwardOut(client: Client, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    // srcIP/srcPort 是 SSH 协议要求的形式参数，0 = 任意端口
    client.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
      if (err) reject(err);
      else resolve(stream);
    });
  });
}

/** 本地转发（-L）：本机监听，流量经 SSH 送到远端目标 */
async function createLocalEntry(client: Client, rule: SshForwardRule): Promise<ForwardEntry> {
  const handle = await startLocalForward({
    bindHost: rule.bindHost || '127.0.0.1',
    bindPort: rule.bindPort,
    targetHost: rule.targetHost,
    targetPort: rule.targetPort,
    openStream: (host, port) => forwardOut(client, host, port)
  });
  return {
    rule,
    port: handle.port,
    connections: () => handle.connections,
    close: handle.close
  };
}

/** 动态转发（-D）：本机 SOCKS5 代理，目标由客户端请求指定 */
async function createDynamicEntry(client: Client, rule: SshForwardRule): Promise<ForwardEntry> {
  const handle = await startSocks5Server({
    bindHost: rule.bindHost || '127.0.0.1',
    bindPort: rule.bindPort,
    openStream: (host, port) => forwardOut(client, host, port)
  });
  return {
    rule,
    port: handle.port,
    connections: () => handle.connections,
    close: handle.close
  };
}

/** 远程转发（-R）：远端监听，流量回传到本机目标 */
async function createRemoteEntry(client: Client, rule: SshForwardRule): Promise<ForwardEntry> {
  const bindHost = rule.bindHost || '127.0.0.1';
  const boundPort = await new Promise<number>((resolve, reject) => {
    client.forwardIn(bindHost, rule.bindPort, (err, port) => {
      if (err) reject(err);
      else resolve(port ?? rule.bindPort);
    });
  });

  let connections = 0;
  const active = new Set<net.Socket>();

  /**
   * 'tcp connection' 是连接级事件（同一 client 上所有 remote 转发共用），
   * 因此必须按 destPort 过滤，否则多条规则会互相截走对方的流量。
   */
  const onTcpConnection = (
    details: { destPort: number },
    accept: () => ClientChannel,
    reject: () => void
  ) => {
    if (details.destPort !== boundPort) return;
    const channel = accept();
    const local = net.connect(rule.targetPort, rule.targetHost);
    connections += 1;
    active.add(local);

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      active.delete(local);
      local.destroy();
      channel.destroy();
    };

    local.on('error', dispose);
    local.on('close', dispose);
    channel.on('error', dispose);
    channel.on('close', dispose);
    local.once('connect', () => {
      if (disposed) return;
      channel.pipe(local).pipe(channel);
    });
    // 本机目标连不上时明确拒绝，避免远端一直等
    local.once('error', () => {
      try {
        reject();
      } catch {
        // 拒绝失败（通道已关闭）无需处理
      }
    });
  };

  client.on('tcp connection', onTcpConnection);

  return {
    rule,
    port: boundPort,
    connections: () => connections,
    close: async () => {
      client.off('tcp connection', onTcpConnection);
      for (const socket of active) socket.destroy();
      active.clear();
      await new Promise<void>((resolve) => {
        client.unforwardIn(bindHost, boundPort, () => resolve());
      });
    }
  };
}

async function createEntry(client: Client, rule: SshForwardRule): Promise<ForwardEntry> {
  if (rule.type === 'local') return createLocalEntry(client, rule);
  if (rule.type === 'remote') return createRemoteEntry(client, rule);
  return createDynamicEntry(client, rule);
}

function toStatus(
  entry: ForwardEntry,
  state: 'active' | 'error',
  error?: string
): SshForwardStatus {
  return {
    rule: entry.rule,
    state,
    boundPort: entry.port,
    connections: entry.connections(),
    ...(error ? { error } : {})
  };
}

/**
 * 启动一条转发。同一连接上同 id 的规则不可重复启动（避免重复监听同一端口）。
 * 启动失败会自行清理已占用的资源，不留半启动状态。
 */
export async function startForward(
  connId: string,
  client: Client,
  rule: SshForwardRule
): Promise<SshForwardStatus> {
  const epoch = connRecycleEpochs.get(connId) ?? 0;
  let perConn = forwards.get(connId);
  if (!perConn) {
    perConn = new Map();
    forwards.set(connId, perConn);
  }
  if (perConn.has(rule.id)) throw new Error('该转发规则已在运行中');

  let entry: ForwardEntry;
  try {
    entry = await createEntry(client, rule);
  } catch (error) {
    // 仅当回收代际与 map 引用都未变时才清理：否则此刻的空 map 可能属于新连接
    if (
      (connRecycleEpochs.get(connId) ?? 0) === epoch &&
      forwards.get(connId) === perConn &&
      perConn.size === 0
    ) {
      forwards.delete(connId);
    }
    throw error;
  }
  // 建 entry 期间连接已被销毁回收：本次启动作废（见 connRecycleEpochs 注释）
  if ((connRecycleEpochs.get(connId) ?? 0) !== epoch) {
    await entry.close().catch(() => undefined);
    throw new Error('连接已断开，转发未启动');
  }
  // 建 entry 期间同 id 已被并发启动或 map 已被替换：晚到者让位并自关，不覆盖已有条目
  const current = forwards.get(connId);
  if (current !== perConn || current.has(rule.id)) {
    await entry.close().catch(() => undefined);
    throw new Error(current === perConn ? '该转发规则已在运行中' : '连接已断开，转发未启动');
  }
  current.set(rule.id, entry);
  return toStatus(entry, 'active');
}

/** 停止一条转发；规则不存在或关闭异常时均为幂等空操作（条目已先摘除，不留死监听） */
export async function stopForward(connId: string, ruleId: string): Promise<void> {
  const perConn = forwards.get(connId);
  const entry = perConn?.get(ruleId);
  if (!perConn || !entry) return;
  perConn.delete(ruleId);
  if (perConn.size === 0) forwards.delete(connId);
  await entry.close().catch(() => undefined);
}

/** 列出转发；传 connId 只列该连接，否则列全部 */
export function listForwards(connId?: string): SshForwardStatus[] {
  const result: SshForwardStatus[] = [];
  const groups = connId ? [forwards.get(connId)] : [...forwards.values()];
  for (const perConn of groups) {
    if (!perConn) continue;
    for (const entry of perConn.values()) result.push(toStatus(entry, 'active'));
  }
  return result;
}

/** 回收某连接上的全部转发（连接断开/销毁时必须调用，否则会留下监听端口） */
export async function closeForwardsOf(connId: string): Promise<void> {
  // 代际自增：让建 entry 中的 startForward 感知「连接已被回收」（见 connRecycleEpochs 注释）
  connRecycleEpochs.set(connId, (connRecycleEpochs.get(connId) ?? 0) + 1);
  const perConn = forwards.get(connId);
  if (!perConn) return;
  forwards.delete(connId);
  await Promise.allSettled([...perConn.values()].map((entry) => entry.close()));
}
