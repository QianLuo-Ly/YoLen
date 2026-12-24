import type { UpdateDownloadProgress } from '@shared/types';

/**
 * 更新状态跟踪（全局单例 store）：记录更新进度，驱动 App 根部的不可关闭「安装中」遮罩。
 *
 * 遮罩只在安装（覆盖更新）阶段显示（见 isUpdateWaitVisible），下载与校验阶段后台静默；
 * 自动更新由 App 启动时发起，手动更新在「设置 → 关于」发起，两条入口共用同一份状态；
 * 进度事件来自主进程广播，store 只订阅一次。
 */

export type UpdateWaitPhase =
  | 'idle'
  /** 已决定更新、正在拉清单 / 等首个进度事件 */
  | 'preparing'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'elevating';

export interface UpdateWaitState {
  phase: UpdateWaitPhase;
  /** 目标版本号（展示用；未知为 null） */
  version: string | null;
  /** 已下载字节数 */
  received: number;
  /** 总字节数（0 = 未知） */
  total: number;
  /** 下载百分比 0-100 */
  percent: number;
}

export const IDLE_UPDATE_WAIT: UpdateWaitState = {
  phase: 'idle',
  version: null,
  received: 0,
  total: 0,
  percent: 0
};

/**
 * 更新遮罩是否显示：只在进入「安装（覆盖更新）」阶段才亮起。
 * 下载 / 校验全程后台静默进行，不打断用户当前操作。
 */
export function isUpdateWaitVisible(phase: UpdateWaitPhase): boolean {
  return phase === 'installing' || phase === 'elevating';
}

/** 进度事件 → 遮罩状态（纯函数，供单测锁死状态机：任何失败都回到 idle 交给 toast） */
export function applyUpdateProgress(
  prev: UpdateWaitState,
  progress: UpdateDownloadProgress
): UpdateWaitState {
  switch (progress.status) {
    case 'downloading':
      return {
        ...prev,
        phase: 'downloading',
        received: progress.received,
        total: progress.total,
        percent: progress.percent
      };
    case 'done':
      // 下载完成到 installing 之间主进程要做签名校验（最多 15s）：仍保持遮罩并显示「校验中」
      return { ...prev, phase: 'verifying', received: progress.received, percent: 100 };
    case 'installing':
      return { ...prev, phase: 'installing' };
    case 'elevating':
      return { ...prev, phase: 'elevating' };
    case 'error':
    case 'install-error':
      return IDLE_UPDATE_WAIT;
    default:
      return prev;
  }
}

let state: UpdateWaitState = IDLE_UPDATE_WAIT;
const listeners = new Set<() => void>();
let bound = false;

function setState(next: UpdateWaitState): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

/** 首次需要时绑定一次主进程进度广播（模块级单例，各入口共用同一份遮罩状态） */
function ensureBound(): void {
  if (bound) return;
  if (typeof window === 'undefined' || !window.yolen) return;
  if (typeof window.yolen.onUpdateDownloadProgress !== 'function') return;
  bound = true;
  window.yolen.onUpdateDownloadProgress((progress) => {
    setState(applyUpdateProgress(state, progress));
  });
}

/** 发起更新前调用：绑定进度广播并记录目标版本（遮罩仅安装阶段显示，下载过程后台静默） */
export function beginUpdateWait(version: string | null): void {
  ensureBound();
  setState({ phase: 'preparing', version, received: 0, total: 0, percent: 0 });
}

/** 取消 / 失败 / 未真正开始下载时收起遮罩 */
export function cancelUpdateWait(): void {
  setState(IDLE_UPDATE_WAIT);
}

export function subscribeUpdateWait(listener: () => void): () => void {
  ensureBound();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUpdateWaitSnapshot(): UpdateWaitState {
  return state;
}
