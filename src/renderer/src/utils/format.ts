/**
 * 文件大小 / 速率格式化（字节 → B / KB / MB / GB，单位自适应；KB 以上保留 1 位小数）。
 * 先取整再判单位：调用方可能传入浮点（如网络速率 = 字节差 / 间隔秒），
 * 直接拼接会让 B 级数值显示成 `842.3529411764706 B`（监控面板折线图刻度/速率曾如此）。
 */
export function formatSize(bytes: number): string {
  const rounded = Math.round(bytes);
  if (rounded < 1024) return `${rounded} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = rounded / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

/** 时间戳格式化（zh-CN、24 小时制；空值显示 —） */
export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}
