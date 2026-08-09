import { useEffect, useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { ModalActions } from '@/components/ui/ModalActions';

interface Props {
  table: string;
  sql: string;
  error?: string;
  onClose: () => void;
}

/** DDL 弹窗：展示数据表建表 SQL，可一键复制 */
export function DdlModal({ table, sql, error, onClose }: Props) {
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);

  // 卸载时清理定时器，防弹窗关闭后 setState
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    []
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(sql);
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时忽略
    }
  };

  return (
    <Modal open title={`建表语句 · ${table}`} width={720} onClose={onClose}>
      {error && <div className="modal-error">{error}</div>}
      <pre className="ddl-sql">{sql}</pre>
      <ModalActions
        onCancel={onClose}
        cancelLabel="关闭"
        onConfirm={() => void handleCopy()}
        confirmLabel={copied ? '已复制 ✓' : '复制'}
        confirmVariant="save"
        confirmDisabled={!sql}
      />
    </Modal>
  );
}
