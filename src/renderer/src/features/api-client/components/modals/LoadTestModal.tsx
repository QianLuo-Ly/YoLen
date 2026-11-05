import { useEffect, useRef, useState } from 'react';
import type { ApiRequestData } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { FormField } from '@/components/ui/FormField';
import { ModalActions } from '@/components/ui/ModalActions';

interface Props {
  /** 已解析好环境变量的请求（发送前替换完成） */
  request: ApiRequestData;
  onClose: () => void;
}

interface Summary {
  total: number;
  failed: number;
  min: number;
  max: number;
  avg: number;
  p95: number;
  totalMs: number;
  qps: number;
}

/** 汇总耗时统计：min / max / avg / p95 */
function summarize(durations: number[], failed: number, totalMs: number): Summary {
  const sorted = [...durations].sort((a, b) => a - b);
  const sum = durations.reduce((a, b) => a + b, 0);
  return {
    total: durations.length,
    failed,
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
    avg: durations.length ? sum / durations.length : 0,
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
    totalMs,
    qps: totalMs > 0 ? durations.length / (totalMs / 1000) : 0
  };
}

/**
 * 压测弹窗：对当前请求并发执行 N 次，统计成功率与耗时分布。
 * 请求逐次走主进程 IPC（无 CORS 限制），分批派发避免瞬时打满。
 */
export function LoadTestModal({ request, onClose }: Props) {
  const [concurrency, setConcurrency] = useState(5);
  const [total, setTotal] = useState(100);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [statusCounts, setStatusCounts] = useState<Record<number, number>>({});
  const abortRef = useRef(false);

  // 卸载即终止压测：Esc/遮罩点击会绕过「停止」按钮直接关弹窗（Modal 的 onClose 无条件），
  // 不置位 abortRef 的话 while 循环继续在后台盲打请求，用户以为已停止
  useEffect(() => {
    return () => {
      abortRef.current = true;
    };
  }, []);

  const handleRun = async () => {
    abortRef.current = false;
    setRunning(true);
    setProgress(0);
    setSummary(null);
    setStatusCounts({});
    // 边界钳制：并发 1~50、总量 1~5000（HTML max 只是提示，需在 JS 侧兜底）
    const safeConcurrency = Math.min(50, Math.max(1, Math.floor(concurrency) || 1));
    const safeTotal = Math.min(5000, Math.max(1, Math.floor(total) || 1));

    try {
      const durations: number[] = [];
      const counts: Record<number, number> = {};
      let failed = 0;
      const startTotal = performance.now();

      let sent = 0;
      while (sent < safeTotal && !abortRef.current) {
        const batch = Math.min(safeConcurrency, safeTotal - sent);
        // 批内单个请求 reject（IPC 异常）不中断整体压测，计入失败
        const batchResults = await Promise.all(
          Array.from({ length: batch }, async () => {
            const t0 = performance.now();
            try {
              const res = await window.yolen.sendApiRequest(request);
              if (res.ok) {
                counts[res.status] = (counts[res.status] ?? 0) + 1;
              } else {
                failed += 1;
              }
            } catch {
              failed += 1;
            }
            return performance.now() - t0;
          })
        );
        durations.push(...batchResults);
        sent += batch;
        setProgress(sent);
      }

      const totalMs = performance.now() - startTotal;
      setSummary(summarize(durations, failed, totalMs));
      setStatusCounts(counts);
    } finally {
      // 任何异常路径都恢复按钮状态，避免弹窗永久卡「停止」
      setRunning(false);
    }
  };

  const handleStop = () => {
    abortRef.current = true;
  };

  return (
    <Modal open title="压测" width={560} onClose={onClose}>
      <p className="modal-desc">
        对当前请求执行并发压力测试，统计成功率与耗时分布（P95 为 95% 请求的耗时上界）。
      </p>
      <div className="setting-field-row">
        <FormField label="并发数">
          <input
            className="text-input"
            type="number"
            min={1}
            max={50}
            value={concurrency}
            disabled={running}
            onChange={(e) => setConcurrency(Math.max(1, Number(e.target.value) || 1))}
          />
        </FormField>
        <FormField label="总请求数">
          <input
            className="text-input"
            type="number"
            min={1}
            max={5000}
            value={total}
            disabled={running}
            onChange={(e) => setTotal(Math.max(1, Number(e.target.value) || 1))}
          />
        </FormField>
      </div>

      {running && (
        <div className="load-test-progress">
          <div className="load-test-progress-bar">
            <div
              className="load-test-progress-fill"
              style={{
                // 钳制 100%：输入值被 JS 侧安全总量截断时进度不会溢出
                width: `${total > 0 ? Math.min(100, (progress / total) * 100) : 0}%`
              }}
            />
          </div>
          <span className="load-test-progress-text">
            {progress} / {total}
          </span>
        </div>
      )}

      {summary && (
        <div className="load-test-result">
          <div className="load-test-grid">
            <div className="load-test-cell">
              <span className="load-test-value">{summary.total}</span>
              <span className="load-test-label">总请求</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value ok">{summary.total - summary.failed}</span>
              <span className="load-test-label">成功</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value err">{summary.failed}</span>
              <span className="load-test-label">失败</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value">{summary.avg.toFixed(1)} ms</span>
              <span className="load-test-label">平均</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value">{summary.min.toFixed(0)} ms</span>
              <span className="load-test-label">最小</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value">{summary.max.toFixed(0)} ms</span>
              <span className="load-test-label">最大</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value accent">{summary.p95.toFixed(0)} ms</span>
              <span className="load-test-label">P95</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value">{summary.qps.toFixed(1)}</span>
              <span className="load-test-label">QPS</span>
            </div>
            <div className="load-test-cell">
              <span className="load-test-value">{(summary.totalMs / 1000).toFixed(1)} s</span>
              <span className="load-test-label">总耗时</span>
            </div>
          </div>
          <div className="load-test-status">
            {Object.entries(statusCounts)
              .sort(([a], [b]) => Number(a) - Number(b))
              .map(([code, count]) => (
                <span className="load-test-status-chip" key={code}>
                  {code}: {count}
                </span>
              ))}
          </div>
        </div>
      )}

      <ModalActions
        onCancel={onClose}
        cancelLabel="关闭"
        cancelDisabled={running}
        onConfirm={running ? handleStop : () => void handleRun()}
        confirmLabel={running ? '停止' : '开始压测'}
        confirmVariant={running ? 'danger' : 'send'}
      />
    </Modal>
  );
}
