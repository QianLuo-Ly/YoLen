import type { WebContents } from 'electron';
import type { Client } from 'ssh2';
import { DEFAULT_BACKOFF, totalWaitMs } from '../../../net/backoff';
import { createReconnector, type ReconnectController } from '../../../net/reconnectScheduler';
import type { SshConnectionConfig, SshReconnectState } from '@shared/types';
import { connectClient, connectFailure, hostKeyMismatchOf } from './connection';
import { closeForwardsOf } from './forward';
import {
  activeConnections,
  broadcastConnectedIds,
  emit,
  forgetProgressStamp,
  forgetShellOutput,
  forgetTransferCancel,
  getActive,
  hasConnection,
  registerActive,
  unregisterActive,
  type ActiveSsh
} from './runtime';

/**
 * SSH 连接生命周期：建立成功后的登记、意外断线的自动重连、用户/窗口/退出触发的回收。
 * 拨号与会话建立（指纹、跳板机、凭据解密）在 connection.ts，SFTP 在 sftp.ts。
 */

/** connId → 进行中的自动重连控制器（与连接表互补，二者不会同时存在同一条目） */
const reconnectors = new Map<string, ReconnectController>();

/**
 * connId → 等待重连的连接所归属的窗口。
 * 单独记一份的原因：断线等待重连的连接**不在连接表里**，因此窗口销毁与退出清理这两个
 * 按连接表遍历的钩子都会漏掉它——定时器会在窗口早已销毁后继续重试，一旦成功就挂上
 * 一个无人接管的 SSH 连接（keepalive 常驻，且没有任何入口能关掉它）。
 */
const reconnectTargets = new Map<string, WebContents>();

/**
 * WebContents → 渲染上下文代际。
 * 整页刷新复用同一个 WebContents，`isDestroyed()` 为 false，握手中的 SSH_CONNECT 无法靠它识别
 * 旧上下文；上下文失效时代际自增，握手成功后失配即丢弃刚建立的连接（不入连接表）。
 */
const contextGenerations = new WeakMap<WebContents, number>();

/** 取某 WebContents 当前的上下文代际（未记录过为 0） */
export function rendererContextGeneration(contents: WebContents): number {
  return contextGenerations.get(contents) ?? 0;
}

/** 渲染上下文失效的统一回收：先递增代际作废握手中连接，再回收已登记与待重连的连接 */
export function handleRendererContextLost(contents: WebContents): void {
  contextGenerations.set(contents, rendererContextGeneration(contents) + 1);
  destroyConnectionsOf(contents);
  cancelAutoReconnectsOf(contents);
}

/** 销毁连接（含 shell / sftp / client / 跳板机连接）；返回同时被取消的待重连目标窗口 */
export function destroyConnection(connId: string): WebContents | undefined {
  // 转发独立于连接条目存在（连接可能已从表中移除），因此先无条件回收，避免残留监听端口
  void closeForwardsOf(connId);
  // 等待重连的连接也要一并取消：否则「用户点了断开」之后定时器仍会把它重新拉起来
  const pendingTarget = cancelAutoReconnect(connId);
  const active = getActive(connId);
  if (!active) return pendingTarget;
  active.userClosed = true;
  // 先摘除 shell 监听再销毁：避免销毁瞬间旧 shell 的 close/error 事件误推「已断开」/错误
  active.shell?.removeAllListeners();
  try {
    active.shell?.destroy();
  } catch {
    /* 忽略关闭异常 */
  }
  try {
    active.sftp?.end();
  } catch {
    /* 忽略关闭异常 */
  }
  try {
    active.client.end();
  } catch {
    /* 忽略关闭异常 */
  }
  // 跳板机连接不会随目标连接自动结束（隧道流依附其上），必须显式关闭，
  // 否则堡垒机上会持续累积孤儿会话
  try {
    active.jumpClient?.end();
  } catch {
    /* 忽略关闭异常 */
  }
  unregisterActive(connId);
  forgetProgressStamp(connId);
  // 输出合并缓冲先冲刷再丢弃：主动断开的场景里调用方随后还会推 'exit'，
  // 尾部输出必须排在退出提示之前（否则终端最后几行错位）
  forgetShellOutput(connId);
  // 传输取消器同属连接级状态：连接的通道已关闭，残留回调不能再留着取消下一条连接
  forgetTransferCancel(connId);
  return pendingTarget;
}

/**
 * 取消进行中的自动重连（幂等）：用户主动断开、窗口销毁、应用退出、被新连接取代时调用。
 * 控制器自身的 cancel 已幂等（成功/放弃后内部已停止），因此成功与放弃的回调里也直接复用它，
 * 保证「控制器」与「归属窗口」两张表始终同生同灭。返回被取消条目的归属窗口，供断开时补发 exit。
 */
export function cancelAutoReconnect(connId: string): WebContents | undefined {
  const target = reconnectTargets.get(connId);
  reconnectors.get(connId)?.cancel();
  reconnectors.delete(connId);
  reconnectTargets.delete(connId);
  return target;
}

/**
 * 取消待重连连接：传 target 时只处理归属该窗口的（窗口销毁/刷新/崩溃），
 * 不传则处理全部（应用退出）。先快照再遍历——cancelAutoReconnect 会在遍历中删条目。
 */
export function cancelAutoReconnectsOf(target?: WebContents): void {
  for (const [id, owner] of [...reconnectTargets]) {
    if (!target || owner === target) cancelAutoReconnect(id);
  }
}

/** 回收归属于指定渲染上下文的全部活动连接（关窗 / 整页刷新 / 渲染进程崩溃） */
export function destroyConnectionsOf(target: WebContents): void {
  // 先快照再遍历：destroyConnection 会在遍历过程中删条目
  for (const [id, active] of activeConnections()) {
    if (active.target === target) destroyConnection(id);
  }
}

/**
 * 连接意外断开后启动自动重连：指数退避 2s→4s→8s→16s→30s（封顶），连续 5 次失败放弃。
 *
 * 退避曲线、竞态守卫、取消语义都交给 net/reconnectScheduler（有独立单测）；
 * 这里只负责把它的回调翻译成 SSH 会话事件与连接表变更。
 */
export function startAutoReconnect(
  connId: string,
  config: SshConnectionConfig,
  target: WebContents
): void {
  cancelAutoReconnect(connId);
  const controller = createReconnector<{ client: Client; jumpClient?: Client }>({
    // 用同一份配置重新握手（含跳板机与凭据密文，密文解密仍在 connectClient 内统一完成）
    connect: () => connectClient(config),
    // 竞态守卫：等待/握手期间用户可能已手动连上，此时本次重连作废，不得顶掉用户的连接
    hasLiveConnection: () => hasConnection(connId),
    discard: ({ client, jumpClient }) => {
      client.end();
      jumpClient?.end();
    },
    events: {
      scheduled: (attempt, delayMs) => {
        // 先告知再等待：用户看到「第 N 次重连尝试，X 秒后重试」而不是无声假死。
        // 放弃重连不用本事件的字段表达，而是下面独立的 'reconnect-failed'
        // —— 同一件事只用一种事件表达，渲染层无需在两个事件之间做二选一
        emit(
          target,
          connId,
          'reconnecting',
          JSON.stringify({ attempt, delayMs } satisfies SshReconnectState)
        );
      },
      succeeded: ({ client, jumpClient }) => {
        cancelAutoReconnect(connId);
        // 与首次连接共用同一份收尾实现（挂监听 + 登记连接表）
        attachConnection(connId, client, jumpClient, config, target);
        broadcastConnectedIds();
        // shell / sftp / 转发都随旧连接失效；这里只报「链路已恢复」，
        // 由渲染层按需重启 shell（转发不自动重启，避免在用户不知情时重新占用监听端口）
        emit(target, connId, 'reconnected', '连接已自动恢复，正在重启终端会话');
      },
      failed: (_attempt, error) => {
        // 记录指纹不一致详情，供「信任新指纹」及放弃时的提示使用
        connectFailure(connId, error);
      },
      gaveUp: () => {
        cancelAutoReconnect(connId);
        const waited = Math.round(totalWaitMs(DEFAULT_BACKOFF) / 1000);
        const mismatchHint = hostKeyMismatchOf(connId)
          ? '；可能是主机指纹变更，请核对指纹后手动重连'
          : '';
        emit(
          target,
          connId,
          'reconnect-failed',
          `自动重连已连续失败 ${DEFAULT_BACKOFF.maxAttempts} 次（约 ${waited} 秒），已停止重试，请手动重连${mismatchHint}`
        );
      }
    }
  });
  reconnectors.set(connId, controller);
  reconnectTargets.set(connId, target);
  controller.start();
}

/**
 * 把已握手成功的 client 挂上生命周期监听并登记到连接表。
 * 首次连接与自动重连成功后都走这里——两者的收尾逻辑（清理 shell/sftp、回收转发、
 * 广播在线列表、推送事件）必须完全一致，各写一份必然漂移。
 */
export function attachConnection(
  connId: string,
  client: Client,
  jumpClient: Client | undefined,
  config: SshConnectionConfig,
  target: WebContents
): ActiveSsh {
  // 同 id 的旧连接若在本连接握手期间抢先挂上（两个窗口同时连同一个 id），旧连接必须让位：
  // 连接表的不变量是「在表里 = 真的连着」且同 id 只允许一条，直接覆盖条目会让旧 client
  // 变成表里不可寻址的常驻连接——keepalive 一直续着、没有任何入口能关掉，而它的 close
  // 回调又会被下面的「条目已被替换」判定拦掉，永远走不到清理。正常路径（SSH_CONNECT 先
  // destroy、自动重连先过 hasLiveConnection）此处必为空，不会进入这一分支。
  const stale = getActive(connId);
  if (stale && stale.client !== client) destroyConnection(connId);

  const entry: ActiveSsh = { client, jumpClient, target, config, userClosed: false };

  client.on('close', () => {
    // 已被更新的同名连接替换（旧 client 的 close 迟到）时不得收尾，否则会误删新连接条目
    if (getActive(connId)?.client !== client) return;
    unregisterActive(connId);
    forgetProgressStamp(connId);
    // 断线前缓冲的最后一段输出照常送达（随后渲染层会收到 exit），再丢弃合并状态
    forgetShellOutput(connId);
    forgetTransferCancel(connId);
    // shell / sftp 随底层连接一起失效：摘除引用，避免后续操作写到已死通道上
    entry.shell?.removeAllListeners();
    entry.shell = undefined;
    entry.sftp = undefined;
    entry.sftpPromise = undefined;
    // 转发依附于这条连接，端口监听必须随之回收，否则会留下「指向死连接的监听端口」
    void closeForwardsOf(connId);
    // 跳板机连接不随目标连接自动关闭（隧道流依附其上），必须显式释放
    try {
      entry.jumpClient?.end();
    } catch {
      /* 忽略关闭异常 */
    }
    broadcastConnectedIds();

    // 用户主动断开 / 显式关闭了自动重连：按「已断开」收尾，推送事件让会话视图给出手动重连入口
    if (entry.userClosed || entry.config.autoReconnect === false) {
      emit(target, connId, 'exit', '连接已断开');
      return;
    }
    startAutoReconnect(connId, config, target);
  });

  // ready 之后的运行时错误（如网络断开）由 close 收尾清理
  client.on('error', () => {
    /* 忽略，close 事件负责清理 */
  });

  registerActive(connId, entry);
  return entry;
}
