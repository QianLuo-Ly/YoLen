import { useState } from 'react';
import type { ReactNode } from 'react';
import { Modal } from '@/components/ui/Modal';

interface Props {
  title: string;
  message: ReactNode;
  /** 确认按钮文案（默认「确认删除」） */
  confirmLabel?: string;
  /** 执行删除/操作；resolve 后由调用方自行刷新与关闭 */
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}

/** 通用危险操作确认弹窗（删除集合 / 索引 / 数据库 / Key 等，与应用内 Modal 风格统一） */
export function ConfirmActionModal({
  title,
  message,
  confirmLabel = '确认删除',
  onConfirm,
  onClose
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void Promise.resolve(onConfirm())
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <Modal open title={title} width={420} onClose={onClose}>
      <div className="modal-form">
        <p className="modal-confirm-text">{message}</p>
        {error && <div className="modal-error">{error}</div>}
      </div>
      <div className="modal-actions">
        <button className="btn-cancel" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button className="btn-danger-text" disabled={busy} onClick={handleConfirm}>
          {busy ? '操作中…' : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
