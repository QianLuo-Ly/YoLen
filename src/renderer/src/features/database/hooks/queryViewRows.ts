import type { DbQueryResult } from '@shared/types';

/**
 * 职责：分页追加的行数裁剪（纯函数，供 useQueryView 复用）。
 */

/** 行数上限：与 SQL 结果 1000 行产品底线一致，防止连续「加载更多」无限 append */
export const QUERY_VIEW_MAX_ROWS = 1000;

/**
 * 追加一页结果并裁剪到上限；保留前缀而非最新 N 行，因为下一页 offset 由 rowCount 推导。
 * @param prev 当前结果（null 或失败结果时直接采用新页）
 * @param res 新一页结果（调用方保证 ok）
 * @param maxRows 行数上限
 * @returns 合并后的结果与是否发生截断
 */
export function appendQueryRows(
  prev: DbQueryResult | null,
  res: DbQueryResult,
  maxRows = QUERY_VIEW_MAX_ROWS
): { result: DbQueryResult; truncated: boolean } {
  const merged = prev?.ok ? [...prev.rows, ...res.rows] : [...res.rows];
  const truncated = merged.length > maxRows;
  const rows = truncated ? merged.slice(0, maxRows) : merged;
  return { result: { ...res, rows, rowCount: rows.length }, truncated };
}
