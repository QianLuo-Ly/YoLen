import type { WebContents } from 'electron';
import type { Client, ClientChannel, SFTPWrapper } from 'ssh2';
import { broadcastToAll } from '../../lifecycle';
import {
  IpcChannels,
  type SftpProgress,
  type SshConnectionConfig,
  type SshEvent
} from '@shared/types';

/**
 * SSH 会话运行时：活动连接表 + 跨子模块共用的小工具（无活动超时 / 事件推送 / 进度节流）。
 *
 * 单独成文件是**归属**问题而非行数问题：连接表要被 IPC 通道、生命周期钩子、SFTP 操作与
 * 隧道注册表同时读写，若它留在 index.ts，任何一处拆出去都会形成
 * 「index ↔ 子模块」的循环导入。
 */

/** 活动 SSH 连接（client + 惰性 shell/sftp，按连接 id 管理） */
export interface ActiveSsh {
  client: Client;
  /** 跳板机连接（经堡垒机中转时存在）：隧道依附其上，必须与目标连接一同关闭 */
  jumpClient?: Client;
  shell?: ClientChannel;
  /** 最近一次终端尺寸（建 shell 前渲染层可能已发 resize：建连时序上 resize 先于 shell，需缓存待用） */
  shellSize?: { rows: number; cols: number };
  sftp?: SFTPWrapper;
  /** SFTP 通道建立中（并发操作共用同一次建立，避免重复开通道） */
  sftpPromise?: Promise<SFTPWrapper>;
  /** 发起该连接的窗口（窗口销毁时清理连接，断线时也据此推送事件） */
  target: WebContents;
  /** 建立本连接所用的原始配置：自动重连需以同一份配置重新握手（含跳板机与凭据密文） */
  config: SshConnectionConfig;
  /**
   * 用户主动断开标志。destroyConnection 会同步摘除连接表条目，因此 close 回调本身
   * 已能区分「谁断的」；这里额外留一个显式标志，让「不重连」的判定不依赖
   * 「条目是否恰好还在表里」这一偶然事实，后续重构不会被误伤。
   */
  userClosed: boolean;
}

/**
 * 活动连接表。不变量：**在表里 = 真的连着**——数据库隧道注册表正是用 hasConnection()
 * 判断某 SSH 连接可否承载隧道，因此等待自动重连的连接刻意不在此表中
 * （「里面 = 真连着」一旦被打破，数据库会在死连接上开隧道并永久挂起）。
 */
const connections = new Map<string, ActiveSsh>();

/** 各连接最近一次 SFTP 进度上报时间戳（节流 ≤10 次/秒，fastPut/fastGet 每块触发一次 step 会洪泛 IPC） */
const progressLastEmitAt = new Map<string, number>();

/** SFTP 进度上报最小间隔（100ms → ≤10 次/秒/连接） */
const PROGRESS_MIN_INTERVAL_MS = 100;

/** 单操作「无活动超时」（毫秒）：SFTP/exec/shell 建立等持续无响应时防 UI 无限 busy
 *  （对齐 db 查询 30s 上限）。有数据/进度到达即重置计时（慢速但正常推进的传输不被误杀）；
 *  超时只保证响应不无限等待，底层挂起的通道由连接关闭/keepalive 兜底清理。 */
export const OP_TIMEOUT_MS = 30_000;

/**
 * 给 promise 加「无活动超时」：build 接收 notifyActivity，调用方在有数据/进度到达时调用
 * （如 fastPut step、流 data），重置计时；到期 reject 友好错误。onTimeout 用于主动清理
 * （如销毁流）。底层操作超时后仍可能挂起，由连接销毁（destroyConnection）统一收尾。
 */
export function withTimeout<T>(
  build: (notifyActivity: () => void) => Promise<T>,
  what: string,
  onTimeout?: () => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        onTimeout?.();
        reject(
          new Error(`${what}超时（${OP_TIMEOUT_MS / 1000} 秒无响应），请检查网络或服务器状态`)
        );
      }, OP_TIMEOUT_MS);
    };
    arm();
    let promise: Promise<T>;
    try {
      promise = build(arm);
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/** 取活动连接（连接不存在返回 undefined，调用方各自给出语境化错误文案） */
export function getActive(connId: string): ActiveSsh | undefined {
  return connections.get(connId);
}

/** 某连接当前是否真的建立（隧道注册表与「已连接」查询都依赖这条语义） */
export function hasConnection(connId: string): boolean {
  return connections.has(connId);
}

/** 当前在线连接 id 列表（广播负载 / 退出清理遍历） */
export function connectionIds(): string[] {
  return [...connections.keys()];
}

/** 活动连接快照（遍历中会删除条目，调用方必须基于副本迭代） */
export function activeConnections(): Array<[string, ActiveSsh]> {
  return [...connections];
}

/** 登记一条已握手成功的连接 */
export function registerActive(connId: string, entry: ActiveSsh): void {
  connections.set(connId, entry);
}

/** 摘除连接表条目（不做任何资源收尾，收尾见 lifecycle.destroyConnection） */
export function unregisterActive(connId: string): void {
  connections.delete(connId);
}

/** 丢弃某连接的进度节流时间戳（连接断开/销毁后残留会拖慢下一次传输的首帧） */
export function forgetProgressStamp(connId: string): void {
  progressLastEmitAt.delete(connId);
}

/** 向发起窗口推送 SSH 会话事件 */
export function emit(
  target: WebContents | undefined,
  connId: string,
  type: SshEvent['type'],
  data?: string
): void {
  if (!target || target.isDestroyed()) return;
  target.send(IpcChannels.SSH_EVENT, { connId, type, data, time: Date.now() } satisfies SshEvent);
}

// ── 终端输出合并 ─────────────────────────────────────────────────────
// 实现在 shellOutput.ts（不依赖 Electron，可单测）；这里转出，调用方仍从 runtime 取，
// 与「事件推送统一走 runtime」的既有习惯保持一致。
export { emitShellData, flushShellOutput, forgetShellOutput } from './shellOutput';

/** 广播「已建立连接池」变化到渲染层（连接建立/断开/掉线后调用；负载为当前在线连接 id 列表）。
 *  多会话场景下多个连接可同时在线，侧栏状态点与标签页状态据此实时同步（镜像 db 模块模式）。 */
export function broadcastConnectedIds(): void {
  broadcastToAll(IpcChannels.SSH_CONNECTED_CHANGED, connectionIds());
}

/**
 * 上报 SFTP 传输进度：节流到 ≤10 次/秒/连接（fastPut/fastGet 每块触发一次 step，直接发会洪泛 IPC）；
 * force=true 用于传输完成后补发收尾帧，保证最后 100% 必达（被节流窗口吞掉也不会丢）。
 */
export function reportProgress(
  target: WebContents | undefined,
  connId: string,
  progress: SftpProgress,
  force = false
): void {
  if (!target || target.isDestroyed()) return;
  const now = Date.now();
  if (!force && now - (progressLastEmitAt.get(connId) ?? 0) < PROGRESS_MIN_INTERVAL_MS) return;
  progressLastEmitAt.set(connId, now);
  emit(target, connId, 'sftp-progress', JSON.stringify(progress));
}

// ── SFTP 传输取消 ────────────────────────────────────────────────────

/**
 * 传输取消错误：与真实 IO 失败区分开。
 * 取消不是失败——调用方据此返回「已取消」而不是红色错误提示（也不该计入 failed 清单）。
 */
export class TransferCancelledError extends Error {
  constructor(what: string) {
    super(`${what} 已取消`);
    this.name = 'TransferCancelledError';
  }
}

/** 判定是否为用户主动取消（跨模块共用，避免各处字符串比较） */
export function isTransferCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'TransferCancelledError';
}

/**
 * 进行中的 SFTP 传输取消器（connId → 取消器集合）。
 *
 * 一个连接可能同时存在**多个**取消器：批次级（上传多文件时，文件之间的收尾间隙也要能取消）
 * 与单次传输级（正在跑的 fastPut/fastGet，取消要立刻中断等待）。此前是单槽，后登记的覆盖
 * 先登记的，导致「点取消恰好落在两个文件之间」时没有任何取消器可命中，取消静默失效。
 * 集合语义让两者共存：请求取消时全部触发，任一环节都不会漏。
 */
const transferCancels = new Map<string, Set<() => void>>();

/** 登记传输取消器，返回注销函数（传输结束必须调用，否则残留的旧回调会取消后续传输） */
export function registerTransferCancel(connId: string, cancel: () => void): () => void {
  let set = transferCancels.get(connId);
  if (!set) {
    set = new Set();
    transferCancels.set(connId, set);
  }
  set.add(cancel);
  return () => {
    const current = transferCancels.get(connId);
    if (!current) return;
    current.delete(cancel);
    if (current.size === 0) transferCancels.delete(connId);
  };
}

/** 请求取消该连接上的全部进行中传输；返回 false 表示没有可取消的传输（幂等） */
export function requestTransferCancel(connId: string): boolean {
  const set = transferCancels.get(connId);
  if (!set || set.size === 0) return false;
  // 取副本迭代：取消器自身可能在收尾里注销自己
  for (const cancel of [...set]) {
    try {
      cancel();
    } catch {
      // 单个取消器抛错不能阻断其余取消器（否则一处异常就让「取消」整体失效）
    }
  }
  return true;
}

/** 清空某连接的取消登记（连接销毁时兜底，防旧回调在重建连接后误取消） */
export function forgetTransferCancel(connId: string): void {
  transferCancels.delete(connId);
}
