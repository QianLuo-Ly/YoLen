/**
 * 服务器监控解析：通过 SSH 执行一组只读命令（/proc 系），解析 CPU / 内存 / 磁盘 / 负载。
 * 依赖 Linux /proc（非 Linux 系统解析失败时上层显示「不支持」提示）。
 */

/** CPU 采样（/proc/stat 首行 "cpu user nice system idle iowait irq softirq steal ..."） */
export interface CpuSample {
  /** 所有时间片之和（jiffies） */
  total: number;
  /** 空闲时间片（idle + iowait） */
  idle: number;
}

/** 网络采样（/proc/net/dev 累计字节） */
export interface NetworkSample {
  rxBytes: number;
  txBytes: number;
}

/** 一次轮询解析出的监控指标（null = 该项暂不可用） */
export interface MonitorStats {
  /** CPU 使用率（0-100，需要两次采样差值，首次为 null） */
  cpuPct: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  diskUsedKb: number | null;
  diskTotalKb: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  /** 系统已运行秒数（/proc/uptime） */
  uptimeSec: number | null;
  /** 网络接收速率（字节/秒，需要两次采样差值，首次为 null） */
  netRxRate: number | null;
  /** 网络发送速率（字节/秒，需要两次采样差值，首次为 null） */
  netTxRate: number | null;
  /** 主机名 */
  hostname: string | null;
  /** 内核版本 */
  kernel: string | null;
  /** CPU 核数 */
  cpuCores: number | null;
  /** 操作系统类型（如 CentOS Stream 9） */
  osRelease: string | null;
  /** CPU 架构（如 x86_64） */
  arch: string | null;
}

/** 解析结果：指标 + 本次 CPU/网络采样（供下一次差值计算） */
export interface MonitorSample {
  stats: MonitorStats;
  cpu: CpuSample | null;
  net: NetworkSample | null;
}

/** 一次轮询执行的组合命令（--xxx-- 成对分段，便于按块解析；均为只读 POSIX 命令） */
export const MONITOR_CMD = [
  "echo '--cpu--'; head -1 /proc/stat",
  "echo '--mem--'; grep -E 'MemTotal|MemAvailable|SwapTotal|SwapFree' /proc/meminfo 2>/dev/null",
  "echo '--df--'; df -kP / 2>/dev/null | tail -1",
  "echo '--load--'; cat /proc/loadavg 2>/dev/null",
  "echo '--uptime--'; cut -d. -f1 /proc/uptime 2>/dev/null",
  "echo '--net--'; cat /proc/net/dev 2>/dev/null",
  "echo '--hostname--'; uname -n 2>/dev/null",
  "echo '--kernel--'; uname -r 2>/dev/null",
  "echo '--cores--'; nproc 2>/dev/null",
  "echo '--os--'; grep PRETTY_NAME /etc/os-release 2>/dev/null | cut -d'\"' -f2",
  "echo '--arch--'; uname -m 2>/dev/null",
  "echo '--done--'"
].join('; ');

/** 解析 /proc/stat 首行 → CPU 采样；格式不合法返回 null */
export function parseCpuSample(line: string): CpuSample | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 5 || parts[0] !== 'cpu') return null;
  const nums = parts.slice(1).map(Number);
  if (nums.some((n) => Number.isNaN(n))) return null;
  // 内核文档：第 4 项 idle、第 5 项 iowait 均计入空闲
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
  const total = nums.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  return { total, idle };
}

/** 两次 CPU 采样差值 → 使用率（0-100）；间隔无效返回 null */
export function cpuUsage(prev: CpuSample, cur: CpuSample): number | null {
  const dTotal = cur.total - prev.total;
  const dIdle = cur.idle - prev.idle;
  if (dTotal <= 0 || dIdle < 0) return null;
  return Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));
}

/** 从 "MemTotal: 16384000 kB" 行提取 kB 数值 */
function parseMemKb(line: string): number | null {
  const m = line.match(/(\d+)\s*kB/i);
  return m ? parseInt(m[1], 10) : null;
}

/** 解析 /proc/meminfo 中的 MemTotal / MemAvailable → MB；缺任一字段返回 null */
export function parseMeminfo(text: string): { totalMb: number; availableMb: number } | null {
  let total = 0;
  let available = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('MemTotal:')) total = parseMemKb(line) ?? 0;
    else if (line.startsWith('MemAvailable:')) available = parseMemKb(line) ?? 0;
  }
  if (total <= 0 || available <= 0) return null;
  return { totalMb: Math.round(total / 1024), availableMb: Math.round(available / 1024) };
}

/** 解析 df -kP 输出行的根分区行（1024-blocks Used）→ KB；格式不合法返回 null */
export function parseDfKb(line: string): { usedKb: number; totalKb: number } | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 5) return null;
  const total = Number(parts[1]);
  const used = Number(parts[2]);
  if (Number.isNaN(total) || Number.isNaN(used) || total <= 0) return null;
  return { usedKb: used, totalKb: total };
}

/** 解析 /proc/loadavg 前三个字段 → 1/5/15 分钟平均负载 */
export function parseLoadavg(
  line: string
): { load1: number; load5: number; load15: number } | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const [l1, l5, l15] = parts.map(Number);
  if ([l1, l5, l15].some((n) => Number.isNaN(n))) return null;
  return { load1: l1, load5: l5, load15: l15 };
}

/** 解析 /proc/uptime 首个字段（秒） */
export function parseUptimeSec(line: string): number | null {
  const m = line.trim().match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/** 解析 /proc/net/dev → 累计接收/发送字节（排除 lo 回环） */
export function parseNetDev(text: string): NetworkSample | null {
  let rx = 0;
  let tx = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Inter') || trimmed.startsWith('face')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 10) continue;
    const iface = parts[0].replace(':', '');
    if (iface === 'lo') continue; // 跳过回环
    rx += parseInt(parts[1], 10) || 0;
    tx += parseInt(parts[9], 10) || 0;
  }
  if (rx === 0 && tx === 0) return null;
  return { rxBytes: rx, txBytes: tx };
}

/** 两次网络采样差值 → 速率（字节/秒）；间隔无效返回 null */
export function netRate(
  prev: NetworkSample,
  cur: NetworkSample,
  intervalSec: number
): { rxRate: number | null; txRate: number | null } {
  if (intervalSec <= 0) return { rxRate: null, txRate: null };
  const dRx = cur.rxBytes - prev.rxBytes;
  const dTx = cur.txBytes - prev.txBytes;
  return {
    rxRate: dRx >= 0 ? dRx / intervalSec : null,
    txRate: dTx >= 0 ? dTx / intervalSec : null
  };
}

/** 按 --name-- 分段标记切分组合命令输出 */
function splitSections(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  let current = '';
  for (const line of raw.split('\n')) {
    const m = line.match(/^--([a-z]+)--$/);
    if (m) {
      current = m[1];
      map.set(current, '');
      continue;
    }
    if (current) map.set(current, `${map.get(current) ?? ''}${line}\n`);
  }
  return map;
}

/**
 * 解析一次组合命令输出 → 指标 + 本次 CPU/网络采样。
 * prevCpu/prevNet 为上一次轮询的采样（用于差值）；首轮传 null（cpuPct/netRxRate 为 null）。
 * intervalSec 为轮询间隔秒数（用于网络速率计算）。
 * 完全无可解析数据（例如非 Linux）返回 null。
 */
export function parseMonitorOutput(
  raw: string,
  prevCpu: CpuSample | null,
  prevNet: NetworkSample | null,
  intervalSec: number
): MonitorSample | null {
  const sections = splitSections(raw);
  const cpuLine = sections.get('cpu')?.trim();
  const memText = sections.get('mem');
  const dfLine = sections.get('df')?.trim();
  const loadLine = sections.get('load')?.trim();
  const uptimeLine = sections.get('uptime')?.trim();
  const netText = sections.get('net');
  const hostnameLine = sections.get('hostname')?.trim();
  const kernelLine = sections.get('kernel')?.trim();
  const coresLine = sections.get('cores')?.trim();
  const osLine = sections.get('os')?.trim();
  const archLine = sections.get('arch')?.trim();
  if (!cpuLine && !memText && !dfLine && !loadLine) return null;

  const cpu = cpuLine ? parseCpuSample(cpuLine) : null;
  const mem = memText ? parseMeminfo(memText) : null;
  const disk = dfLine ? parseDfKb(dfLine) : null;
  const load = loadLine ? parseLoadavg(loadLine) : null;
  const uptimeSec = uptimeLine ? parseUptimeSec(uptimeLine) : null;
  const net = netText ? parseNetDev(netText) : null;
  const hostname = hostnameLine && hostnameLine.length > 0 ? hostnameLine : null;
  const kernel = kernelLine && kernelLine.length > 0 ? kernelLine : null;
  const cpuCores = coresLine ? parseInt(coresLine, 10) : null;
  const osRelease = osLine && osLine.length > 0 ? osLine : null;
  const arch = archLine && archLine.length > 0 ? archLine : null;

  const netRates =
    prevNet && net ? netRate(prevNet, net, intervalSec) : { rxRate: null, txRate: null };

  const stats: MonitorStats = {
    cpuPct: prevCpu && cpu ? cpuUsage(prevCpu, cpu) : null,
    memUsedMb: mem ? mem.totalMb - mem.availableMb : null,
    memTotalMb: mem ? mem.totalMb : null,
    diskUsedKb: disk ? disk.usedKb : null,
    diskTotalKb: disk ? disk.totalKb : null,
    load1: load?.load1 ?? null,
    load5: load?.load5 ?? null,
    load15: load?.load15 ?? null,
    uptimeSec,
    netRxRate: netRates.rxRate,
    netTxRate: netRates.txRate,
    hostname,
    kernel,
    cpuCores: Number.isFinite(cpuCores) ? cpuCores : null,
    osRelease,
    arch
  };
  return { stats, cpu, net };
}

// ── 折线图纵轴 ──
// 说明：此前按数据 min-max 自动缩放，空闲服务器上（CPU 1% / 内存 5% / 磁盘 1%）
// 刻度取整后五行会塌缩成同一个标签（图上出现多个「1%」），且微小波动被放大成满屏起伏。

/** 纵轴定义：轴顶 + 刻度（含值与显示文本），值域自 0 起 */
export interface ChartAxis {
  /** 轴顶（与数据同尺度；0 基线） */
  max: number;
  /** 刻度（升序，含 0） */
  ticks: Array<{ value: number; label: string }>;
}

/** 百分比折线轴：固定 0-100%（CPU / 内存 / 磁盘按容量百分比阅读，刻度恒为 0/25/50/75/100） */
export function percentAxis(): ChartAxis {
  return {
    max: 100,
    ticks: [0, 25, 50, 75, 100].map((v) => ({ value: v, label: `${v}%` }))
  };
}

/** 速率轴最小轴顶（1 KB/s）：空闲网卡若按 B/s 级出刻度，读数没有参考价值 */
const RATE_AXIS_MIN_BYTES = 1024;
/** 速率单位阶梯（全轴同一单位显示，避免 512 KB/s 与 1.0 MB/s 混排） */
const RATE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
/** 轴顶目标档数：步长按 span / 该值 取好看值 */
const AXIS_TARGET_STEPS = 5;

/** 1 / 2 / 5 × 10^n 中不小于 raw 的最小「好看」步长（raw 非法或非正返回 1） */
export function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const base = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5]) {
    if (m * base >= raw) return m * base;
  }
  return 10 * base;
}

/** 轴刻度数值文本：整数不带小数，小数最多两位（1 / 0.2 / 12） */
function axisNumber(value: number): string {
  return String(Number(value.toFixed(2)));
}

/**
 * 速率折线轴（网络接收 / 发送，单位字节/秒）：0 起、单位自适应、步长取好看值，
 * 轴顶不低于 1 KB/s（空闲网卡不会出现 B/s 级刻度）；标签全轴同单位。
 */
export function rateAxis(peakBytes: number | null | undefined): ChartAxis {
  const peak = Number.isFinite(peakBytes) && (peakBytes ?? 0) > 0 ? (peakBytes as number) : 0;
  // 单位：让轴顶量级落在 [1, 1024) 的最大单位
  let unitIdx = 0;
  let span = Math.max(peak, RATE_AXIS_MIN_BYTES);
  while (span >= 1024 && unitIdx < RATE_UNITS.length - 1) {
    span /= 1024;
    unitIdx += 1;
  }
  const step = niceStep(span / AXIS_TARGET_STEPS);
  const top = Math.max(step, Math.ceil(span / step) * step);
  const scale = 1024 ** unitIdx;
  const unit = RATE_UNITS[unitIdx];
  const ticks: ChartAxis['ticks'] = [];
  for (let i = 0; i * step <= top + step / 2; i += 1) {
    ticks.push({ value: i * step * scale, label: `${axisNumber(i * step)} ${unit}/s` });
  }
  return { max: top * scale, ticks };
}

// ── 折线图几何（viewBox 单位） ──
// 刻度标签与折线必须分属两个区域：早前标签画在绘图区内、折线又横跨全宽，
// 折线会压住/穿过刻度文字（后绘制者在上），故改为「左侧独立刻度栏 + 右侧绘图区」。
const SPARK_WIDTH = 300;
const SPARK_HEIGHT = 120;
/**
 * 左侧刻度栏宽度：标签在栏内水平居中，故宽度需 ≥ 最长标签 + 两侧留白。
 * 最长标签为速率轴的 "1000 MB/s"（9 字符，mono 9px 约 0.6em/字符 ≈ 49），两侧各留约 5。
 */
const SPARK_AXIS_GUTTER = 60;
/** 绘图区上下留白：最高/最低刻度线不贴边、标签文字不被视口裁切 */
const SPARK_PAD_Y = 6;

/** 折线图布局（刻度栏 + 绘图区 + 折线点位） */
export interface SparkLayout {
  /** SVG 视口尺寸（viewBox 用） */
  width: number;
  height: number;
  /** 绘图区左右边界：折线与网格线只在此区间内绘制 */
  plotLeft: number;
  plotRight: number;
  /** 折线点位（"x,y"，可直接用于 <polyline points>） */
  points: string[];
  /** 各刻度对应的水平网格线 y（与 axis.ticks 同序） */
  gridYs: number[];
  /** 刻度标签中心 x（刻度栏内水平居中；纵向由调用方与刻度线对齐） */
  labelCenter: number;
}

/**
 * 计算折线图布局：刻度标签独占左侧刻度栏（栏内水平居中），折线与网格线只画在其右侧——
 * 从几何上保证「折线不压刻度标签」。有效采样点少于 2 个时返回 null（调用方渲染占位）。
 */
export function sparkLayout(data: Array<number | null>, axis: ChartAxis): SparkLayout | null {
  const nums = data.filter((v): v is number => v != null && Number.isFinite(v));
  if (nums.length < 2) return null;
  const max = axis.max > 0 ? axis.max : 1;
  /** 值 → y 坐标（0 贴底、轴顶贴顶；越界值按轴顶绘制，避免画出视口） */
  const yOf = (v: number): number => {
    const clamped = Math.min(Math.max(v, 0), max);
    return SPARK_HEIGHT - SPARK_PAD_Y - (clamped / max) * (SPARK_HEIGHT - SPARK_PAD_Y * 2);
  };
  const plotLeft = SPARK_AXIS_GUTTER;
  const plotRight = SPARK_WIDTH;
  const stepX = (plotRight - plotLeft) / (nums.length - 1);
  return {
    width: SPARK_WIDTH,
    height: SPARK_HEIGHT,
    plotLeft,
    plotRight,
    points: nums.map((v, i) => `${(plotLeft + i * stepX).toFixed(1)},${yOf(v).toFixed(1)}`),
    gridYs: axis.ticks.map((tick) => yOf(tick.value)),
    labelCenter: plotLeft / 2
  };
}
