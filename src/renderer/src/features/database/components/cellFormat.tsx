import type { DbFieldInfo } from '@shared/types';

/** 单元格渲染：按值类型着色（NULL 灰斜 / 数字蓝 / 日期暖黄 / 布尔 / JSON） */
export function formatCell(value: unknown): React.ReactNode {
  if (value === null || value === undefined) {
    return <span className="cell-null">NULL</span>;
  }
  if (typeof value === 'number') {
    return <span className="cell-number">{value}</span>;
  }
  if (typeof value === 'boolean') {
    return <span className="cell-boolean">{String(value)}</span>;
  }
  if (typeof value === 'object') {
    return <span className="cell-json">{JSON.stringify(value)}</span>;
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return <span className="cell-date">{s}</span>;
  }
  return s;
}

/** 单元格文本（编辑输入初始化用） */
export function formatText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 字段悬停提示：注释 + 主键类型 + 字段类型 */
export function fieldTip(info?: DbFieldInfo, primaryCount = 0): string | undefined {
  if (!info) return undefined;
  const parts: string[] = [];
  if (info.comment) parts.push(info.comment);
  if (info.isPrimary) {
    parts.push(
      primaryCount > 1
        ? `联合主键 · 第 ${info.primaryOrder ?? 1} 列（共 ${primaryCount} 列）`
        : '主键'
    );
  }
  if (info.type) parts.push(`类型：${info.type}`);
  return parts.length > 0 ? parts.join('\n') : undefined;
}
