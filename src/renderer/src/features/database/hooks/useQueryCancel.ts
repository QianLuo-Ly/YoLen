import { useCallback } from 'react';
import { CANCELABLE_DB_KINDS, type DbKind } from '@shared/types';
import { messageOf } from '@shared/utils';

/**
 * 职责：查询中断（SQL 控制台 / 表数据视图共用）。
 * 约束：可中断性由连接类型决定（shared 的 CANCELABLE_DB_KINDS）——Redis 无单命令撤销，
 *       不展示取消入口（点了没反应的按钮比不给更糟）。
 *       注意 SQLite 的取消有副作用：sql.js 无语句级中断，实现上是终止 worker 线程，
 *       该连接随后失效需重连（界面上照常显示，用户下次操作会得到「请重新连接」）。
 *       owner 必须与发起查询时的 options.cancelKey 一致：同一连接可能同时跑多个视图的
 *       查询，没有它会退化为「取消队首」，误伤别人的查询。
 * 边界：本 hook 只下发中断请求，不维护「是否有查询在执行」的本地标记（会与真实状态漂移），
 *       提示文案也交由调用方决定，故不产生 UI 副作用。
 */
export function useQueryCancel(
  connectionId: string,
  kind: DbKind | undefined,
  owner?: string
): {
  canCancel: boolean;
  cancel: () => Promise<{ ok: boolean; error?: string }>;
} {
  const canCancel = kind !== undefined && CANCELABLE_DB_KINDS.has(kind);

  const cancel = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    if (!connectionId) return { ok: false, error: '连接不存在' };
    try {
      return await window.yolen.cancelDbQuery(connectionId, owner);
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }, [connectionId, owner]);

  return { canCancel, cancel };
}
