import { useCallback, useEffect, useRef, useState } from 'react';
import type { DbQueryResult } from '@shared/types';
import { messageOf } from '@shared/utils';
import { appendQueryRows, QUERY_VIEW_MAX_ROWS } from './queryViewRows';

interface QueryViewState {
  result: DbQueryResult | null;
  error: string | null;
  /** 行数裁剪等非错误类提示，由视图展示 */
  notice: string | null;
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
 * - 忙状态代际号（busySeq）与结果代际解耦：任何新代际启动时复位 loading/loadingMore，
 *   旧请求的 .finally 不再负责复位，避免 fetcher 变化后 loading 永久为 true。
 */
export function useQueryView(fetcher: (offset: number) => Promise<DbQueryResult>): QueryViewState {
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const requestSeq = useRef(0);
  const busySeq = useRef(0);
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
    const busy = ++busySeq.current;
    // 新代际接管忙状态：复位上一代遗留的忙标记。放到微任务而非 effect 同步体，
    // 避免同步 setState 触发级联渲染；旧请求的 finally 仍由 busySeq 守卫拦住。
    queueMicrotask(() => {
      if (id !== requestSeq.current || busy !== busySeq.current) return;
      setLoading(false);
      setLoadingMore(false);
      setNotice(null);
      setTruncated(false);
    });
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
    const busy = ++busySeq.current;
    setLoading(true);
    setNotice(null);
    setTruncated(false);
    void fetcher(0)
      .then((res) => applyResult(res, id))
      .catch((e) => {
        if (isCurrent(id)) setError(messageOf(e));
      })
      .finally(() => {
        if (busy === busySeq.current) setLoading(false);
      });
  }, [fetcher, applyResult, isCurrent]);

  const loadMore = useCallback(() => {
    if (loadingMore || truncated) return;
    const id = ++requestSeq.current;
    const busy = ++busySeq.current;
    const nextOffset = result?.rowCount ?? 0;
    setLoadingMore(true);
    void fetcher(nextOffset)
      .then((res) => {
        if (!isCurrent(id)) return;
        if (!res.ok) {
          setError(res.error ?? '加载失败');
          return;
        }
        // 合并用 updater 取真实前值；截断提示按发起时的行数估算，幂等且不影响数据
        const hitLimit = (result?.rowCount ?? 0) + res.rows.length > QUERY_VIEW_MAX_ROWS;
        setResult((prev) => appendQueryRows(prev, res).result);
        if (hitLimit) {
          setTruncated(true);
          setNotice(
            `已达 ${QUERY_VIEW_MAX_ROWS} 行展示上限，不再追加更多数据；请缩小查询范围后重新查询`
          );
        }
      })
      .catch((e) => {
        if (isCurrent(id)) setError(messageOf(e));
      })
      .finally(() => {
        if (busy === busySeq.current) setLoadingMore(false);
      });
  }, [fetcher, result, loadingMore, truncated, isCurrent]);

  return {
    result,
    error,
    notice,
    loading,
    loadingMore,
    hasMore: truncated ? false : (result?.hasMore ?? false),
    reload,
    loadMore
  };
}
