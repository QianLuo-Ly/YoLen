import { useEffect, useRef, useState } from 'react';
import type { CpuSample, MonitorStats, NetworkSample } from '../monitor';
import { MONITOR_CMD, parseMonitorOutput, percentAxis, rateAxis, type ChartAxis } from '../monitor';
import { formatSize } from '@/utils/format';
import { InfoIcon } from '@/components/icons';

interface Props {
  connId: string;
}

/** 轮询间隔（毫秒） */
const POLL_MS = 2000;
/** 连续获取失败次数上限（达到后停止轮询，避免对不可达服务器无限重试） */
const MAX_CONSECUTIVE_FAILURES = 3;
/** 折线图保留的采样点数 */
const HISTORY_LEN = 90;

/** 单个采样点（百分比或速率） */
interface MonitorPoint {
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  netRx: number | null;
  netTx: number | null;
}

/**
 * 简易折线图：SVG polyline + 水平网格线 + 刻度标签。
 * 纵轴由 axis 显式给定（不按数据 min-max 缩放）：小数值指标不会出现刻度塌缩成同一标签的情况。
 */
function Sparkline({
  data,
  stroke,
  axis
}: {
  data: Array<number | null>;
  stroke: string;
  /** 纵轴（轴顶 + 刻度，见 monitor.ts 的 percentAxis / rateAxis） */
  axis: ChartAxis;
}) {
  const width = 300;
  const height = 120;
  const pad = 3;
  const nums = data.filter((v): v is number => v != null && Number.isFinite(v));
  if (nums.length < 2) {
    return <div className="monitor-spark-empty">等待采样…</div>;
  }
  const max = axis.max > 0 ? axis.max : 1;
  /** 值 → y 坐标（0 贴底、轴顶贴顶；越界值按轴顶绘制，避免画出视口） */
  const yOf = (v: number) => {
    const clamped = Math.min(Math.max(v, 0), max);
    return height - pad - (clamped / max) * (height - pad * 2);
  };
  const stepX = width / (nums.length - 1);
  const points = nums.map((v, i) => `${(i * stepX).toFixed(1)},${yOf(v).toFixed(1)}`);

  const gridLines = axis.ticks.map((tick, idx) => {
    const y = yOf(tick.value);
    const isTopOrBottom = idx === 0 || idx === axis.ticks.length - 1;
    return (
      <g key={tick.value}>
        <line
          x1="0"
          x2={width}
          y1={y}
          y2={y}
          stroke={isTopOrBottom ? 'var(--border)' : 'var(--border-soft)'}
          strokeWidth={isTopOrBottom ? 1.2 : 0.8}
          strokeDasharray={isTopOrBottom ? 'none' : '4,4'}
        />
        {/* 刻度标签 */}
        <text
          x="2"
          y={y + (idx === 0 ? 10 : -6)}
          fontSize={9}
          fill="var(--fg-dim)"
          fontFamily="var(--font-mono, monospace)"
        >
          {tick.label}
        </text>
      </g>
    );
  });

  return (
    <svg
      className="monitor-spark"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-hidden="true"
    >
      {/* 网格线 */}
      {gridLines}
      {/* 折线 */}
      <polyline
        points={points.join(' ')}
        fill="none"
        stroke={stroke}
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 指标卡片：标题 + 当前值 + 副信息 + 折线图 */
function MonitorCard({
  title,
  value,
  sub,
  stroke,
  data,
  axis,
  children
}: {
  title: string;
  value: string;
  sub?: string;
  stroke: string;
  data: Array<number | null>;
  /** 折线纵轴（百分比 / 速率） */
  axis: ChartAxis;
  children?: React.ReactNode;
}) {
  return (
    <section className="monitor-card">
      <header className="monitor-card-head">
        <span className="monitor-card-title">{title}</span>
        <span className="monitor-card-value">{value}</span>
      </header>
      {sub && <div className="monitor-card-sub">{sub}</div>}
      <Sparkline data={data} stroke={stroke} axis={axis} />
      {children}
    </section>
  );
}

/** 系统信息卡片：纯文本展示，无折线图 */
function SystemInfoCard({
  hostname,
  kernel,
  cpuCores,
  osRelease,
  arch,
  load1,
  load5,
  load15,
  uptimeSec
}: {
  hostname: string | null;
  kernel: string | null;
  cpuCores: number | null;
  osRelease: string | null;
  arch: string | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  uptimeSec: number | null;
}) {
  const items: Array<[string, string]> = [];
  if (osRelease) items.push(['操作系统', osRelease]);
  if (arch) items.push(['架构', arch]);
  if (hostname) items.push(['主机名', hostname]);
  if (kernel) items.push(['内核', kernel]);
  if (cpuCores != null) items.push(['CPU 核数', String(cpuCores)]);
  if (load1 != null && load5 != null && load15 != null) {
    items.push(['负载', `${load1.toFixed(2)} / ${load5.toFixed(2)} / ${load15.toFixed(2)}`]);
  }
  if (uptimeSec != null) items.push(['已运行', formatUptime(uptimeSec)]);

  return (
    <section className="monitor-card monitor-sysinfo-card">
      <header className="monitor-card-head">
        <span className="monitor-card-title">系统信息</span>
      </header>
      <div className="monitor-sysinfo-list">
        {items.length === 0 ? (
          <div className="monitor-sysinfo-empty">暂无数据</div>
        ) : (
          items.map(([label, val]) => (
            <div key={label} className="monitor-sysinfo-row">
              <span className="monitor-sysinfo-label">{label}</span>
              <span className="monitor-sysinfo-value">{val}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

/** 已运行时长（秒 → 人类可读） */
function formatUptime(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

/**
 * 服务器监控面板：每 2s 通过 SSH 执行只读 /proc 命令，解析并绘制
 * CPU / 内存 / 磁盘使用率折线 + 负载与运行时间。
 * 依赖 Linux /proc；非 Linux 系统显示不支持提示。
 * 生命周期：由父组件按 tab 条件挂载，切换走即卸载停止轮询。
 */
export function ServerMonitorPanel({ connId }: Props) {
  const [latest, setLatest] = useState<MonitorStats | null>(null);
  const [history, setHistory] = useState<MonitorPoint[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  // 上一次 CPU/网络采样（差值计算使用率/速率）；闭包内需要最新值，用 ref 保存
  const prevCpuRef = useRef<CpuSample | null>(null);
  const prevNetRef = useRef<NetworkSample | null>(null);
  const lastTickRef = useRef<number>(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failCount = 0;

    const tick = async () => {
      try {
        const now = Date.now();
        const intervalSec = lastTickRef.current > 0 ? (now - lastTickRef.current) / 1000 : 0;
        lastTickRef.current = now;

        const res = await window.yolen.sshExec(connId, MONITOR_CMD);
        if (cancelled) return;
        if (!res.ok) throw new Error(res.error ?? '获取系统状态失败');
        // 成功即重置连续失败计数
        failCount = 0;
        const sample = parseMonitorOutput(
          res.data ?? '',
          prevCpuRef.current,
          prevNetRef.current,
          intervalSec
        );
        if (!sample) {
          // 输出存在但完全无法解析（非 Linux /proc 场景）
          setUnsupported(true);
          setError(null);
          return;
        }
        setUnsupported(false);
        setError(null);
        prevCpuRef.current = sample.cpu;
        prevNetRef.current = sample.net;
        setLatest(sample.stats);
        setHistory((h) => {
          const { stats } = sample;
          const point: MonitorPoint = {
            cpu: stats.cpuPct,
            mem:
              stats.memUsedMb != null && stats.memTotalMb
                ? (stats.memUsedMb / stats.memTotalMb) * 100
                : null,
            disk:
              stats.diskUsedKb != null && stats.diskTotalKb
                ? (stats.diskUsedKb / stats.diskTotalKb) * 100
                : null,
            netRx: stats.netRxRate,
            netTx: stats.netTxRate
          };
          const next = [...h, point];
          return next.length > HISTORY_LEN ? next.slice(next.length - HISTORY_LEN) : next;
        });
      } catch (e) {
        if (cancelled) return;
        failCount += 1;
        // 连续失败达到上限：停止轮询（sshExec 超时/网络断开场景，避免 setInterval 叠加与无限重试）
        if (failCount >= MAX_CONSECUTIVE_FAILURES) {
          setError(`连续 ${MAX_CONSECUTIVE_FAILURES} 次获取系统状态失败，已停止轮询`);
          return;
        }
        setError(String(e));
      }
      // setTimeout 链：上一次 tick 完成后再调度下一次（串行，杜绝轮询 tick 重叠叠加）
      if (!cancelled) timer = setTimeout(() => void tick(), POLL_MS);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [connId]);

  const s = latest;
  const memPct =
    s?.memUsedMb != null && s.memTotalMb ? Math.round((s.memUsedMb / s.memTotalMb) * 100) : null;
  const diskPct =
    s?.diskUsedKb != null && s.diskTotalKb
      ? Math.round((s.diskUsedKb / s.diskTotalKb) * 100)
      : null;

  // 网络速率格式化
  const formatRate = (bytesPerSec: number | null): string => {
    if (bytesPerSec == null) return '--';
    return `${formatSize(bytesPerSec)}/s`;
  };

  // 百分比折线固定 0-100% 轴；速率折线按峰值自适应（0 起、好看步长、不低于 1 KB/s）
  const pctAxis = percentAxis();
  const peakOf = (pick: (p: MonitorPoint) => number | null): number =>
    history.reduce((m, p) => Math.max(m, pick(p) ?? 0), 0);
  const rxAxis = rateAxis(peakOf((p) => p.netRx));
  const txAxis = rateAxis(peakOf((p) => p.netTx));

  return (
    <div className="monitor-panel">
      {(error || unsupported) && (
        <div className={`monitor-status${unsupported && !error ? ' warn' : ' error'}`}>
          <InfoIcon size={13} />
          {unsupported && !error ? '当前系统不提供 /proc 指标（实时监控仅支持 Linux）' : error}
        </div>
      )}
      <div className="monitor-grid">
        <MonitorCard
          title="CPU 使用率"
          value={s?.cpuPct != null ? `${s.cpuPct.toFixed(1)}%` : '--'}
          stroke="var(--accent)"
          data={history.map((p) => p.cpu)}
          axis={pctAxis}
        />
        <MonitorCard
          title="内存"
          value={memPct != null ? `${memPct}%` : '--'}
          sub={
            s?.memUsedMb != null && s.memTotalMb
              ? `${formatSize(s.memUsedMb * 1024 * 1024)} / ${formatSize(s.memTotalMb * 1024 * 1024)}`
              : undefined
          }
          stroke="var(--success)"
          data={history.map((p) => p.mem)}
          axis={pctAxis}
        />
        <MonitorCard
          title="磁盘（/）"
          value={diskPct != null ? `${diskPct}%` : '--'}
          sub={
            s?.diskUsedKb != null && s.diskTotalKb
              ? `${formatSize(s.diskUsedKb * 1024)} / ${formatSize(s.diskTotalKb * 1024)}`
              : undefined
          }
          stroke="var(--warning)"
          data={history.map((p) => p.disk)}
          axis={pctAxis}
        />
        <MonitorCard
          title="网络接收"
          value={formatRate(s?.netRxRate ?? null)}
          stroke="#a78bfa"
          data={history.map((p) => p.netRx)}
          axis={rxAxis}
        />
        <MonitorCard
          title="网络发送"
          value={formatRate(s?.netTxRate ?? null)}
          stroke="#f472b6"
          data={history.map((p) => p.netTx)}
          axis={txAxis}
        />
        <SystemInfoCard
          hostname={s?.hostname ?? null}
          kernel={s?.kernel ?? null}
          cpuCores={s?.cpuCores ?? null}
          osRelease={s?.osRelease ?? null}
          arch={s?.arch ?? null}
          load1={s?.load1 ?? null}
          load5={s?.load5 ?? null}
          load15={s?.load15 ?? null}
          uptimeSec={s?.uptimeSec ?? null}
        />
      </div>
      <div className="monitor-footer">
        <span className="monitor-footer-hint">每 2 秒自动刷新</span>
      </div>
    </div>
  );
}
