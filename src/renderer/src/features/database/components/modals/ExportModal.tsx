import { useEffect, useMemo, useRef, useState } from 'react';
import type { DbKind, DbQueryResult } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { copyText } from '@/utils/clipboard';
import { cellText, quoteIdent, sqlLiteral, tableRef } from '../sql/sql';

interface Props {
  result: DbQueryResult;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
  kind: DbKind;
  /**
   * 可选格式（默认三种）。时序库（InfluxDB）没有 SQL INSERT 语义，
   * 由调用方传入 ['csv','json'] 避免展示无法执行的语句。
   */
  formats?: ExportFormat[];
  /** 弹窗标题里的对象名（默认 table；InfluxDB 用「bucket / measurement」） */
  title?: string;
  onClose: () => void;
}

type ExportFormat = 'csv' | 'sql' | 'json';

const ALL_FORMATS: { key: ExportFormat; label: string }[] = [
  { key: 'csv', label: 'CSV' },
  { key: 'sql', label: 'SQL INSERT' },
  { key: 'json', label: 'JSON' }
];

/** 文件名非法字符替换（measurement / bucket 名可能含 / 等字符） */
function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_');
}

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** 导出弹窗：表数据 → CSV / SQL INSERT / JSON，支持预览、复制、下载 */
export function ExportModal({
  result,
  database,
  schema = '',
  table,
  kind,
  formats = ALL_FORMATS.map((f) => f.key),
  title,
  onClose
}: Props) {
  const formatOptions = ALL_FORMATS.filter((f) => formats.includes(f.key));
  const [format, setFormat] = useState<ExportFormat>(formatOptions[0]?.key ?? 'csv');
  const [copied, setCopied] = useState(false);
  // 复制提示定时器（卸载时清理，防弹窗关闭后仍 setState）
  const copiedTimerRef = useRef<number | null>(null);

  // 卸载时清理定时器
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    []
  );

  const content = useMemo(() => {
    const { fields, rows } = result;
    if (format === 'csv') {
      const header = fields.map((f) => csvEscape(f)).join(',');
      const lines = rows.map((r) => fields.map((f) => csvEscape(cellText(r[f]))).join(','));
      // \uFEFF BOM 前缀：Excel 以 UTF-8 打开 CSV 时中文不乱码
      return `\uFEFF${[header, ...lines].join('\n')}`;
    }
    if (format === 'json') {
      return JSON.stringify(rows, null, 2);
    }
    // sql insert（字符串字面量统一走 sqlLiteral：MySQL 转义反斜杠，PG 不转）
    return rows
      .map((r) => {
        const cols = fields.map((f) => quoteIdent(kind, f)).join(', ');
        const vals = fields.map((f) => sqlLiteral(kind, r[f])).join(', ');
        return `INSERT INTO ${tableRef(kind, database, table, schema)} (${cols}) VALUES (${vals});`;
      })
      .join('\n');
  }, [result, format, kind, database, table, schema]);

  const ext = format === 'csv' ? 'csv' : format === 'json' ? 'json' : 'sql';
  const fileName = `${safeFileName(table)}.${ext}`;

  const handleCopy = async () => {
    if (!(await copyText(content))) return;
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const handleDownload = () => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Modal
      open
      title={`导出 · ${title ?? table}（${result.rowCount} 行）`}
      width={680}
      onClose={onClose}
    >
      <div className="export-bar">
        {formatOptions.map((f) => (
          <button
            key={f.key}
            className={`export-format${format === f.key ? ' active' : ''}`}
            onClick={() => setFormat(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>
      <pre className="ddl-sql">{content || '（无数据）'}</pre>
      <div className="modal-actions">
        <span className="export-file-name">{fileName}</span>
        <button className="btn-cancel" onClick={onClose}>
          关闭
        </button>
        <button className="btn-save" onClick={() => void handleCopy()} disabled={!content}>
          {copied ? '已复制 ✓' : '复制'}
        </button>
        <button className="btn-send" onClick={handleDownload} disabled={!content}>
          下载 {fileName}
        </button>
      </div>
    </Modal>
  );
}
