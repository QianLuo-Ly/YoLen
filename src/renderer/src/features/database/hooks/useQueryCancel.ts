import { useCallback } from 'react';
import { CANCELABLE_DB_KINDS, type DbKind } from '@shared/types';
import { messageOf } from '@shared/utils';

/**
 * 查询中断（SQL 控制台 / 表数据视图共用）。
 *
 * 可中断性由连接类型决定（shared 的 CANCELABLE_DB_KINDS）：SQLite 为同步执行、
 * Redis 无单命令撤销，这两类不展示取消入口——给出点了没反应的按钮比不给更糟。
 *
 * owner 为发起方标识，必须与发起查询时 options.cancelKey 一致：同一连接上可能同时跑着
 * 多个视图的查询，没有它会退化为「取消队首」，误伤别人的查询。
 *
 * 「是否有查询在执行」由调用方既有的 loading 状态判断，本 hook 只负责下发中断请求，
 * 不引入第二份可能与真实执行状态漂移的本地标记；提示文案交由调用方决定
 * （SQL 控制台在结果区展示，表数据视图走 toast），故此处不产生 UI 副作用。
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
