import { useCallback, useEffect, useRef, useState } from 'react';
import type { MqMetricsSnapshot } from '@shared/types';
import { messageOf } from '@shared/utils';
import { EmptyState } from '@/components/ui/EmptyState';
import { formatDateTime } from '@/utils/format';

interface Props {
  connectionId: string;
}

/**
 * MQ 监控面板：展示 broker 级指标（对象数量 / 消息吞吐 / 资源水位）。
 *
 * 指标口径与格式化全部在主进程完成（见 mq/metrics.ts），这里只做排版；
 * 各类型能力差异很大，取不到的部分由 note 明确说明，不给「空白即正常」的假象。
 */
export function MqMetricsView({ connectionId }: Props) {
  const [data, setData] = useState<MqMetricsSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 刷新代际号：连续点击刷新时丢弃过期响应，防旧结果覆盖新结果
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await window.yolen.listMqMetrics(connectionId);
      if (seq !== seqRef.current) return;
      if (res.ok) setData(res);
      else setError(res.error ?? '读取监控指标失败');
    } catch (e) {
      if (seq !== seqRef.current) return;
      setError(messageOf(e));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [connectionId]);

  // 进入视图即采集一次（异步包装，避免 effect 内同步 setState 触发级联渲染）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await Promise.resolve();
      if (!cancelled) await load();
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const groups = data?.groups ?? [];
  const hasMetrics = groups.some((g) => g.metrics.length > 0);

  return (
    <div className="mq-metrics">
      <div className="mq-toolbar">
        <button className="btn-send" disabled={loading} onClick={() => void load()}>
          {loading ? '采集中…' : '刷新'}
        </button>
        {data?.time ? (
          <span className="mq-selected-dest">采集于 {formatDateTime(data.time)}</span>
        ) : null}
      </div>

      {error && <div className="db-error">{error}</div>}

      {!loading && !error && !hasMetrics && (
        <EmptyState
          variant="hint"
          // note 只在「没有数据」时下发（主进程侧控制），有 note 才指路，否则不要指向不存在的说明
          title={
            data?.note
              ? '当前类型没有可读取的监控指标（见下方说明）'
              : '未能从当前连接读取到监控指标，可稍后刷新重试'
          }
        />
      )}

      {hasMetrics && (
        <div className="mq-metrics-groups">
          {groups.map((group) => (
            <div key={group.title} className="mq-metrics-group">
              <div className="mq-metrics-group-title">{group.title}</div>
              <div className="mq-metrics-grid">
                {group.metrics.map((m) => (
                  <div key={m.label} className="mq-metric" title={m.hint}>
                    <span className="mq-metric-label">{m.label}</span>
                    <span className={`mq-metric-value tone-${m.tone ?? 'normal'}`}>{m.value}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {data?.note && <div className="mq-metrics-note">{data.note}</div>}
    </div>
  );
}
