/**
 * 标签关闭策略（全项目单一事实源）：
 * 关闭非激活标签 → 激活标签不变；关闭激活标签 → 激活其左邻（无则右邻，再无可选则 null）。
 * 供 useTableTabs / useSshTabs / ApiTabsView 共用，避免同一规则多处实现漂移。
 */

/** 标签的抽象形状：只需 id 即可参与关闭策略计算 */
export interface ClosableTab {
  id: string;
}

/**
 * 计算关闭指定标签后的标签状态：
 * @param tabs 关闭前的标签数组
 * @param activeId 关闭前的激活标签 id（可能为 null）
 * @param closingId 正在关闭的标签 id
 * @returns 关闭后的标签数组与激活 id（数组不含被关闭的标签）
 */
export function computeTabsAfterClose<T extends ClosableTab>(
  tabs: T[],
  activeId: string | null,
  closingId: string
): { tabs: T[]; activeId: string | null } {
  const next = tabs.filter((t) => t.id !== closingId);
  let nextActive = activeId;
  if (closingId === activeId) {
    if (next.length === 0) {
      nextActive = null;
    } else {
      const idx = tabs.findIndex((t) => t.id === closingId);
      // 先左邻后右邻，兜底最后一个
      nextActive = tabs[idx - 1]?.id ?? tabs[idx + 1]?.id ?? next[next.length - 1].id;
    }
  }
  return { tabs: next, activeId: nextActive };
}
