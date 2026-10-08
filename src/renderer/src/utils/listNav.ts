/**
 * 列表键盘导航的下标运算：边界收敛 + 环形推进。
 *
 * 独立成纯函数（无 React 依赖）有两个原因：
 * 1. 可单测——「快速连按时下标不推进」这类缺陷在组件里极难覆盖；
 * 2. 调用方必须把结果交给 `setState(prev => ...)` 的 updater 形式，
 *    否则会读到 React 闭包里的陈旧下标（同批次多次按键只前进一格后卡住）。
 */

/** 把任意下标收敛到 [0, total) 内；total 为 0 时无有效下标，返回 -1 */
export function clampIndex(index: number, total: number): number {
  if (total <= 0) return -1;
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), total - 1);
}

/** 环形推进：在 total 项中从 index 移动 step 步（step 可为负），越界回绕 */
export function stepIndex(index: number, step: number, total: number): number {
  if (total <= 0) return 0;
  const base = clampIndex(index, total);
  return (base + step + total) % total;
}
