import { useMemo, useState } from 'react';
import type { DbKind, DbQueryResult } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { cellText, quoteIdent, tableRef } from './sql';

interface Props {
  result: DbQueryResult;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
  kind: DbKind;
  onClose: () => void;
}

type ExportFormat = 'csv' | 'sql' | 'json';

const FORMATS: { key: ExportFormat; label: string }[] = [
  { key: 'csv', label: 'CSV' },
  { key: 'sql', label: 'SQL INSERT' },
  { key: 'json', label: 'JSON' }
];

function csvEscape(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** 导出弹窗：表数据 → CSV / SQL INSERT / JSON，支持预览、复制、下载 */
export function ExportModal({ result, database, schema = '', table, kind, onClose }: Props) {
  const [format, setFormat] = useState<ExportFormat>('csv');
  const [copied, setCopied] = useState(false);

  const content = useMemo(() => {
    const { fields, rows } = result;
    if (format === 'csv') {
      const header = fields.map((f) => csvEscape(f)).join(',');
      const lines = rows.map((r) => fields.map((f) => csvEscape(cellText(r[f]))).join(','));
      return [header, ...lines].join('\n');
    }
    if (format === 'json') {
      return JSON.stringify(rows, null, 2);
    }
    // sql insert
    return rows
      .map((r) => {
        const cols = fields.map((f) => quoteIdent(kind, f)).join(', ');
        const vals = fields
          .map((f) => {
            const v = r[f];
            if (v === null || v === undefined) return 'NULL';
            if (typeof v === 'number' || typeof v === 'boolean') return String(v);
            return `'${String(v).replace(/'/g, "''")}'`;
          })
          .join(', ');
        return `INSERT INTO ${tableRef(kind, database, table, schema)} (${cols}) VALUES (${vals});`;
      })
      .join('\n');
  }, [result, format, kind, database, table, schema]);

  const ext = format === 'csv' ? 'csv' : format === 'json' ? 'json' : 'sql';
  const fileName = `${table}.${ext}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 忽略
    }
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
    <Modal open title={`导出 · ${table}（${result.rowCount} 行）`} width={680} onClose={onClose}>
      <div className="export-bar">
        {FORMATS.map((f) => (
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
