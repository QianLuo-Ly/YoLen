import type { MqMetric, MqMetricsGroup, MqMetricTone } from '@shared/types';

/**
 * MQ 监控指标的共用格式化与构造工具。
 *
 * 为什么格式化放主进程：各驱动拿到的都是原始数值（bytes / rate / 计数），
 * 若在渲染层格式化就要按类型各写一套单位与阈值；统一在这里做，
 * 渲染层只负责排版，指标口径也只有一份。
 */

/** 字节数格式化（B / KB / MB / GB，保留一位小数；无值显示 —） */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.abs(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const sign = bytes < 0 ? '-' : '';
  return `${sign}${unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 速率格式化（条/秒，保留一位小数） */
export function formatRate(perSecond: number | undefined): string {
  if (perSecond === undefined || !Number.isFinite(perSecond)) return '—';
  return `${perSecond >= 100 ? Math.round(perSecond) : perSecond.toFixed(1)}/s`;
}

/** 计数格式化（千分位分隔） */
export function formatCount(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

/** 百分比（入参已是 0~100 的百分数） */
export function formatPercent(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

/** 时长格式化（秒 → 天/时/分；用于 broker uptime） */
export function formatUptime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分 ${total % 60} 秒`;
}

/**
 * 运行时长毫秒 → 秒。
 *
 * 各 broker 的 uptime 一律按**毫秒**返回（ActiveMQ Artemis/Classic 的 broker mbean `Uptime`、
 * RabbitMQ `/api/nodes` 的 `uptime`），而 formatUptime 按秒算——不换算会把 2 小时显示成
 * 「83 天 8 小时」。也**不要按数量级猜**（曾用「>1e6 才当毫秒」）：broker 刚重启时毫秒值很小，
 * 会被原样当秒，10 分钟的运行时长显示成「6 天 22 小时」。所有运行时长指标统一走这里。
 */
export function uptimeSeconds(milliseconds: number | undefined): number | undefined {
  if (milliseconds === undefined) return undefined;
  return milliseconds / 1000;
}

/** 阈值判定：usage 为百分比（0~100），超过 85% 记危险、70% 记注意 */
export function usageTone(percent: number | undefined): MqMetricTone {
  if (percent === undefined || !Number.isFinite(percent)) return 'normal';
  if (percent >= 85) return 'danger';
  if (percent >= 70) return 'warn';
  return 'normal';
}

/** 构造指标项（省略 undefined 值会显示 —，不隐藏字段，保证面板结构稳定） */
export function metric(
  label: string,
  value: string,
  options?: { hint?: string; tone?: MqMetricTone }
): MqMetric {
  return {
    label,
    value,
    ...(options?.hint ? { hint: options.hint } : {}),
    ...(options?.tone ? { tone: options.tone } : {})
  };
}

/** 去掉没有有效值的分组与指标（避免整屏 —），全部无效时返回空数组 */
export function compactGroups(groups: MqMetricsGroup[]): MqMetricsGroup[] {
  return groups
    .map((g) => ({ ...g, metrics: g.metrics.filter((m) => m.value !== '—') }))
    .filter((g) => g.metrics.length > 0);
}

/** 从 Management API / Jolokia 的嵌套对象里安全取数字（缺失 / 类型不符返回 undefined） */
export function numOf(source: unknown, ...path: string[]): number | undefined {
  let cursor: unknown = source;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  if (typeof cursor === 'number' && Number.isFinite(cursor)) return cursor;
  if (typeof cursor === 'string' && cursor.trim() !== '') {
    const n = Number(cursor);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** 从对象里安全取字符串（缺失返回 undefined） */
export function strOf(source: unknown, ...path: string[]): string | undefined {
  let cursor: unknown = source;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return typeof cursor === 'string' && cursor ? cursor : undefined;
}
