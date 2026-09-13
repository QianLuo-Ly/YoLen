import { describe, expect, it } from 'vitest';
import { formatDateTime, formatSize } from './format';

describe('formatSize', () => {
  it('B 级数值取整（浮点速率不再显示长小数）', () => {
    expect(formatSize(0)).toBe('0 B');
    // 网络速率 = 字节差 / 间隔秒，天然是浮点（监控面板折线图刻度曾显示 842.3529411764706 B）
    expect(formatSize(842.3529411764706)).toBe('842 B');
    expect(formatSize(1023)).toBe('1023 B');
    expect(formatSize(1023.4)).toBe('1023 B');
  });

  it('取整后越界进位到上一单位（不出现 1024 B）', () => {
    expect(formatSize(1023.6)).toBe('1.0 KB');
  });

  it('KB / MB / GB 自适应，保留 1 位小数', () => {
    expect(formatSize(1024)).toBe('1.0 KB');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatSize(1024 ** 3)).toBe('1.0 GB');
    expect(formatSize(1024 ** 4)).toBe('1.0 TB');
  });

  it('大值不降级到更小单位（封顶 TB）', () => {
    expect(formatSize(1024 ** 5)).toBe('1024.0 TB');
  });
});

describe('formatDateTime', () => {
  it('空值显示 —（不渲染 1970 时间）', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime(0)).toBe('—');
    expect(formatDateTime(undefined)).toBe('—');
  });
});
