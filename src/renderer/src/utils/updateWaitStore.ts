import type { UpdateDownloadProgress } from '@shared/types';

/**
 * 更新状态跟踪（全局单例 store）：记录更新进度，驱动 App 根部的不可关闭「安装中」遮罩。
 *
 * 遮罩只在安装（覆盖更新）阶段显示（见 isUpdateWaitVisible）；下载与校验阶段不弹遮罩，
 * 由启动时的绿色 toast + 侧栏底部状态栏（见 isUpdateStatusVisible）告知后台下载进度；
 * 自动更新由 App 启动时发起，手动更新在「设置 → 关于」发起，两条入口共用同一份状态；
 * 进度事件来自主进程广播，store 只订阅一次。
 * 一次下载会话由代际号标识：只有领起该会话的入口能复位它，避免双入口并发时误收状态栏。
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

/** 单阶段文案：侧栏状态栏 label 与安装遮罩文案共用（版本号后缀由 formatUpdateStatus 追加） */
export interface UpdatePhaseTexts {
  label: string;
  title: string;
  desc: string;
  note?: string;
}

/** 各阶段文案单一事实源：formatUpdateStatus 与 UpdateWaitModal 都从这里取 */
export const UPDATE_PHASE_TEXTS: Record<UpdateWaitPhase, UpdatePhaseTexts> = {
  idle: { label: '', title: '', desc: '' },
  preparing: {
    label: '正在准备下载更新',
    title: '正在准备下载更新',
    desc: '正在获取新版本信息…',
    note: '请稍候 · 无需任何操作'
  },
  downloading: {
    label: '正在后台下载更新',
    title: '正在下载新版本',
    desc: '下载完成后会自动校验、安装并重启 YoLen',
    note: '期间无需任何操作'
  },
  verifying: {
    label: '正在校验更新包',
    title: '正在校验安装包',
    desc: '下载已完成，正在校验安装包完整性与数字签名…',
    note: '请稍候 · 无需任何操作'
  },
  installing: {
    label: '',
    title: '正在安装更新',
    desc: 'YoLen 即将关闭并完成安装，完成后会自动重新打开',
    note: '期间无需任何操作'
  },
  elevating: {
    label: '',
    title: '需要管理员权限',
    desc: '请在系统弹出的 UAC 窗口中点击「是」，安装才能继续',
    note: '若没看到弹窗，请检查任务栏是否有闪烁的盾牌图标'
  }
};

/**
 * 更新遮罩是否显示：只在进入「安装（覆盖更新）」阶段才亮起。
 * @returns 仅 installing / elevating 为 true，下载 / 校验全程后台静默
 */
export function isUpdateWaitVisible(phase: UpdateWaitPhase): boolean {
  return phase === 'installing' || phase === 'elevating';
}

/**
 * 侧栏底部「后台更新状态栏」是否显示：下载 / 校验阶段亮起（与遮罩互斥）。
 * @returns 仅 preparing / downloading / verifying 为 true；安装阶段由全屏遮罩接管
 */
export function isUpdateStatusVisible(phase: UpdateWaitPhase): boolean {
  return phase === 'preparing' || phase === 'downloading' || phase === 'verifying';
}

/**
 * 后台更新状态栏文案（纯函数，供单测锁定各阶段措辞）
 * @param state 当前更新状态（version 为空时省略版本号后缀）
 * @returns label 与可选百分比 progress；idle / 安装阶段返回空 label
 */
export function formatUpdateStatus(state: UpdateWaitState): {
  label: string;
  progress?: string;
  percent?: number;
} {
  const versionLabel = state.version ? ` v${state.version}` : '';
  switch (state.phase) {
    case 'preparing':
      return { label: `${UPDATE_PHASE_TEXTS.preparing.label}${versionLabel}` };
    case 'downloading': {
      const percent = state.percent > 0 ? Math.min(100, Math.max(0, state.percent)) : undefined;
      return {
        label: `${UPDATE_PHASE_TEXTS.downloading.label}${versionLabel}`,
        progress: percent === undefined ? undefined : `${percent}%`,
        percent
      };
    }
    case 'verifying':
      return { label: `${UPDATE_PHASE_TEXTS.verifying.label}${versionLabel}` };
    default:
      return { label: '' };
  }
}

/**
 * 进度事件 → 遮罩状态（纯函数，供单测锁死状态机：任何失败都回到 idle 交给 toast）
 * @param prev 当前状态（保留 version / 未涉及的字段）
 * @param progress 主进程广播的进度事件
 * @returns 下一状态；error / install-error 返回 IDLE_UPDATE_WAIT，未知状态原样返回 prev
 */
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
/** 当前下载会话代际：begin 成功领起新会话时递增，cancel 凭它判定所有权 */
let generation = 0;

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

/**
 * 发起更新前领起一次下载会话：仅 idle（新会话）时重置进度并记录版本，返回本次会话代际号。
 * 已有会话在跑（启动自动下载 / 另一入口已发起）时返回 null：调用方不是所有者，
 * 既不重置阶段与版本号，也不得随后复位状态栏。
 * @param version 目标版本号（未知传 null）
 * @returns 本次会话代际号；已有会话且未复位为 idle 时返回 null
 */
export function beginUpdateWait(version: string | null): number | null {
  ensureBound();
  if (state.phase !== 'idle') return null;
  generation += 1;
  setState({ phase: 'preparing', version, received: 0, total: 0, percent: 0 });
  return generation;
}

/**
 * 取消 / 失败 / 未真正开始下载时收起状态栏：仅持有当前会话代际号的一方可以复位。
 * @param session beginUpdateWait 返回的代际号（null / 过期代际一律忽略）
 */
export function cancelUpdateWait(session: number | null): void {
  if (session === null || session !== generation) return;
  setState(IDLE_UPDATE_WAIT);
}

/**
 * 订阅全局状态变化（首次订阅时绑定进度广播）
 * @param listener 状态变化回调（每次 setState 触发）
 * @returns 取消订阅函数
 */
export function subscribeUpdateWait(listener: () => void): () => void {
  ensureBound();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 全局状态快照（useSyncExternalStore 读值用）
 * @returns 当前状态对象，不可直接修改
 */
export function getUpdateWaitSnapshot(): UpdateWaitState {
  return state;
}
