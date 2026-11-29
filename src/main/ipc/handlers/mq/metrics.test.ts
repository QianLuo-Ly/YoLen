import { describe, expect, it } from 'vitest';
import {
  compactGroups,
  formatBytes,
  formatCount,
  formatPercent,
  formatRate,
  formatUptime,
  metric,
  numOf,
  strOf,
  uptimeSeconds,
  usageTone
} from './metrics';

/**
 * 指标格式化的口径回归：这些值直接进用户可见面板，
 * 单位/精度错了比「不显示」更糟（会让人按错误数量判断容量与速率）。
 */
describe('MQ 指标格式化', () => {
  it('字节数按 1024 进位，缺值不伪装成 0', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.0 GB');
    expect(formatBytes(undefined)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });

  it('速率保留一位小数，大值取整（避免 1234.5/s 这种噪声位）', () => {
    expect(formatRate(0)).toBe('0.0/s');
    expect(formatRate(0.42)).toBe('0.4/s');
    expect(formatRate(1234.5)).toBe('1235/s');
    expect(formatRate(undefined)).toBe('—');
  });

  it('计数带千分位', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(1234567)).toBe('1,234,567');
    expect(formatCount(undefined)).toBe('—');
  });

  it('百分比固定一位小数', () => {
    expect(formatPercent(0)).toBe('0.0%');
    expect(formatPercent(66.666)).toBe('66.7%');
    expect(formatPercent(undefined)).toBe('—');
  });

  it('运行时长按天/时/分拆分', () => {
    expect(formatUptime(0)).toBe('0 分 0 秒');
    expect(formatUptime(59)).toBe('0 分 59 秒');
    expect(formatUptime(3661)).toBe('1 小时 1 分');
    expect(formatUptime(90061)).toBe('1 天 1 小时');
    expect(formatUptime(undefined)).toBe('—');
  });

  it('各 broker 的毫秒 uptime 统一换算（RabbitMQ /api/nodes 与 ActiveMQ mbean 同口径）', () => {
    // 2 小时：漏换算会显示成「83 天 8 小时」（把毫秒当秒）
    expect(formatUptime(uptimeSeconds(2 * 3600 * 1000))).toBe('2 小时 0 分');
    // 刚重启 10 分钟：曾按数量级猜，小值被原样当秒 → 显示成 6 天
    expect(formatUptime(uptimeSeconds(10 * 60 * 1000))).toBe('10 分 0 秒');
    expect(uptimeSeconds(undefined)).toBeUndefined();
  });

  it('资源水位阈值：70% 起注意、85% 起危险', () => {
    expect(usageTone(69.9)).toBe('normal');
    expect(usageTone(70)).toBe('warn');
    expect(usageTone(84.9)).toBe('warn');
    expect(usageTone(85)).toBe('danger');
    expect(usageTone(undefined)).toBe('normal');
  });

  it('嵌套取值容错：路径中断或类型不符返回 undefined', () => {
    const payload = { message_stats: { publish_details: { rate: 12.5 } }, v: '3.13.0', n: 7 };
    expect(numOf(payload, 'message_stats', 'publish_details', 'rate')).toBe(12.5);
    expect(numOf(payload, 'message_stats', 'ack_details', 'rate')).toBeUndefined();
    expect(numOf(payload, 'v')).toBeUndefined();
    expect(numOf(payload, 'n')).toBe(7);
    expect(strOf(payload, 'v')).toBe('3.13.0');
    expect(strOf(payload, 'n')).toBeUndefined();
  });

  it('compactGroups 丢掉空指标与空分组，但保留真实的 0', () => {
    const groups = compactGroups([
      { title: 'A', metrics: [metric('零', '0'), metric('空', '—')] },
      { title: 'B', metrics: [metric('空', '—')] }
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].title).toBe('A');
    expect(groups[0].metrics.map((m) => m.label)).toEqual(['零']);
  });
});
