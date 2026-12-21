import { persistLocal } from '@/utils/persist';

/**
 * API 请求参数区（Params / Headers / Body 等标签页）高度：
 * 拖动「请求区 ↔ 响应区」之间的分隔条调整，跨已打开请求标签共享并持久化。
 *
 * 为什么独立成 store：ApiTabsView 会保留每个已打开请求的编辑器实例（非激活仅隐藏），
 * 若高度只存在单个组件 state 里，切标签后各请求显示的高度会不一致。
 */

const STORAGE_KEY = 'yolen.api.reqPanelHeight';
/** 参数区最小高度（再小连输入行都放不下） */
export const REQ_PANEL_MIN = 80;
/** 参数区默认高度（沿用改造前 .request-tab-content 的固定值） */
export const REQ_PANEL_DEFAULT = 240;

function readStored(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= REQ_PANEL_MIN) return saved;
  } catch {
    // localStorage 不可用（隐私模式 / 单测环境）
  }
  return REQ_PANEL_DEFAULT;
}

let height = readStored();
const listeners = new Set<() => void>();

export function subscribeReqPanelHeight(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getReqPanelHeight(): number {
  return height;
}

/** 拖拽松手时提交一次（拖拽过程直接改 CSS 变量，不逐帧触发 React 渲染） */
export function setReqPanelHeight(next: number): void {
  const clamped = Math.max(REQ_PANEL_MIN, Math.round(next));
  if (clamped === height) return;
  height = clamped;
  persistLocal(STORAGE_KEY, String(clamped));
  for (const listener of listeners) listener();
}

/** 拖动目标高度夹在 [最小高度, max]（max 由容器剩余空间决定） */
export function clampReqPanelHeight(next: number, max: number): number {
  return Math.max(REQ_PANEL_MIN, Math.min(max, next));
}
