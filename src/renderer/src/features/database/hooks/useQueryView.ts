import { useCallback, useEffect, useRef, useState } from 'react';
import type { DbQueryResult } from '@shared/types';
import { messageOf } from '@shared/utils';

interface QueryViewState {
  result: DbQueryResult | null;
  error: string | null;
  loading: boolean;
  loadingMore: boolean;
  /** 是否还有更多数据（MongoDB/ES 分页） */
  hasMore: boolean;
  /** 手动刷新（按钮点击）：立即置 loading 并重新请求第一页 */
  reload: () => void;
  /** 加载下一页（追加到当前结果尾部） */
  loadMore: () => void;
}

/**
 * 异步查询视图通用状态机：result / error / loading + 自动初始加载 + 手动刷新 + 分页加载更多。
 *
 * - `fetcher` 应为 useCallback 包裹的纯查询函数（内部不 setState），接收 offset 页码；
 *   引用变化（如 DSL/过滤器提交后）时 effect 自动重置并加载第一页。
 * - 所有 setState 均发生在 .then/.catch 异步回调或事件处理器中，符合 react-hooks 规则。
 * - 请求代际号（requestSeq）：reload / loadMore / 自动重载共用，最新发起的请求胜出，
 *   避免并发时旧参数请求的结果覆盖新结果。
 */
export function useQueryView(fetcher: (offset: number) => Promise<DbQueryResult>): QueryViewState {
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const requestSeq = useRef(0);
  const isCurrent = useCallback((id: number) => id === requestSeq.current, []);

  const applyResult = useCallback(
    (res: DbQueryResult, id: number) => {
      if (!isCurrent(id)) return;
      setResult(res.ok ? res : null);
      setError(res.ok ? null : (res.error ?? '查询失败'));
    },
    [isCurrent]
  );

  // 初始加载 + fetcher 引用变化（查询参数提交）时重置并加载第一页；
  // 不在此同步 setLoading（首屏由 skeleton 兜底），cleanup 作废旧请求
  useEffect(() => {
    const id = ++requestSeq.current;
    void fetcher(0)
      .then((res) => applyResult(res, id))
      .catch((e) => {
        if (isCurrent(id)) setError(messageOf(e));
      });
    return () => {
      if (requestSeq.current === id) requestSeq.current += 1;
    };
  }, [fetcher, applyResult, isCurrent]);

  const reload = useCallback(() => {
    const id = ++requestSeq.current;
    setLoading(true);
    void fetcher(0)
      .then((res) => applyResult(res, id))
      .catch((e) => {
        if (isCurrent(id)) setError(messageOf(e));
      })
      .finally(() => {
        if (isCurrent(id)) setLoading(false);
      });
  }, [fetcher, applyResult, isCurrent]);

  const loadMore = useCallback(() => {
    if (loadingMore) return;
    const id = ++requestSeq.current;
    const nextOffset = result?.rowCount ?? 0;
    setLoadingMore(true);
    void fetcher(nextOffset)
      .then((res) => {
        if (!isCurrent(id)) return;
        if (!res.ok) {
          setError(res.error ?? '加载失败');
          return;
        }
        setResult((prev) => {
          if (!prev || !prev.ok) return res;
          return {
            ...res,
            rows: [...prev.rows, ...res.rows],
            rowCount: prev.rowCount + res.rows.length
          };
        });
      })
      .catch((e) => {
        if (isCurrent(id)) setError(messageOf(e));
      })
      .finally(() => {
        if (isCurrent(id)) setLoadingMore(false);
      });
  }, [fetcher, result, loadingMore, isCurrent]);

  return {
    result,
    error,
    loading,
    loadingMore,
    hasMore: result?.hasMore ?? false,
    reload,
    loadMore
  };
}
