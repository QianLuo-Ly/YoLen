import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';

interface Props {
  table: string;
  sql: string;
  error?: string;
  onClose: () => void;
}

/** DDL 弹窗：展示数据表建表 SQL，可一键复制 */
export function DdlModal({ table, sql, error, onClose }: Props) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(sql);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时忽略
    }
  };

  return (
    <Modal open title={`建表语句 · ${table}`} width={720} onClose={onClose}>
      {error && <div className="modal-error">{error}</div>}
      <pre className="ddl-sql">{sql}</pre>
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          关闭
        </button>
        <button className="btn-save" onClick={() => void handleCopy()} disabled={!sql}>
          {copied ? '已复制 ✓' : '复制'}
        </button>
      </div>
    </Modal>
  );
}
