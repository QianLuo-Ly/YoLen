import { IpcChannels, type SshEvent } from '@shared/types';

/**
 * 终端输出的 IPC 合并层（独立成文件是为了可单测：这里不碰 Electron，
 * 只依赖 `send` / `isDestroyed` 两个能力，测试注入假对象即可）。
 *
 * 为什么需要合并：ssh2 的 channel 按**读取块**触发 data（几十 KB 一次）。
 * 高频输出（cat 大文件 / docker logs -f / 编译日志）时逐块 webContents.send
 * 会在主进程与渲染层之间每秒堆出上百条 IPC——每条都要结构化克隆，并在渲染层
 * 逐个订阅者回调。项目在输入方向早已做了 rAF 聚合（TerminalView）、SFTP 进度
 * 早有 100ms 节流（reportProgress），输出是唯一没有聚合的方向，恰是数据量最大的。
 *
 * 合并窗口取一帧（16ms）：xterm 本身按帧渲染，对观感无影响，
 * IPC 次数从「每块一条」降到「每帧最多一条」。
 */

/** 事件接收端：只取真正用到的能力，便于单测注入 */
export interface ShellOutputTarget {
  isDestroyed(): boolean;
  send(channel: string, payload: SshEvent): void;
}

/** 合并窗口（约一帧） */
export const OUTPUT_FLUSH_MS = 16;
/** 单连接待发输出上限：持续涌入时超限立即冲刷，防缓冲无界增长 */
export const OUTPUT_MAX_PENDING = 256 * 1024;

interface ShellOutputState {
  target: ShellOutputTarget;
  pending: string;
  timer: ReturnType<typeof setTimeout> | null;
}

const shellOutputs = new Map<string, ShellOutputState>();

/**
 * 立即冲刷该连接待发的终端输出。
 * close / error / 连接销毁前必须调用：否则缓冲里的最后一段输出会随定时器一起消失，
 * 且「exit」事件会抢在它前面到达，终端最后几行错位。
 */
export function flushShellOutput(connId: string): void {
  const state = shellOutputs.get(connId);
  if (!state) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.pending) return;
  const data = state.pending;
  state.pending = '';
  if (state.target.isDestroyed()) return;
  state.target.send(IpcChannels.SSH_EVENT, {
    connId,
    type: 'data',
    data,
    time: Date.now()
  } satisfies SshEvent);
}

/** 终端输出入口（合并后发送）：16ms 窗口内的多块输出拼成一条 IPC */
export function emitShellData(target: ShellOutputTarget, connId: string, data: string): void {
  if (!data) return;
  let state = shellOutputs.get(connId);
  if (!state) {
    state = { target, pending: '', timer: null };
    shellOutputs.set(connId, state);
  }
  // 同一连接的 target 理论恒定（窗口销毁会连带清理连接），这里同步一次防止复用旧引用
  state.target = target;
  state.pending += data;
  if (state.pending.length >= OUTPUT_MAX_PENDING) {
    flushShellOutput(connId);
    return;
  }
  if (state.timer === null) {
    state.timer = setTimeout(() => flushShellOutput(connId), OUTPUT_FLUSH_MS);
    // 诊断性定时器不该拖住进程退出
    if (typeof state.timer === 'object') state.timer.unref?.();
  }
}

/** 摘除输出缓冲（连接销毁时调用）：先冲刷再丢弃，保证尾部输出不悬空 */
export function forgetShellOutput(connId: string): void {
  flushShellOutput(connId);
  shellOutputs.delete(connId);
}
