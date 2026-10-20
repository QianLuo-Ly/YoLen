import { useState } from 'react';
import type { ReactNode } from 'react';
import { Modal } from '@/components/ui/Modal';
import { messageOf } from '@shared/utils';

interface Props {
  title: string;
  message: ReactNode;
  /** 确认按钮文案（默认「确认删除」） */
  confirmLabel?: string;
  /** 弹窗宽度（默认 420；短文案场景可传小值如 360） */
  width?: number;
  /** 执行删除/操作；resolve 后由调用方自行刷新与关闭 */
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}

/** 通用危险操作确认弹窗（删除集合 / 索引 / 数据库 / Key / Pod / 远端文件等，与应用内 Modal 风格统一） */
export function ConfirmActionModal({
  title,
  message,
  confirmLabel = '确认删除',
  width = 420,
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
      .catch((e) => setError(messageOf(e)))
      .finally(() => setBusy(false));
  };

  return (
    <Modal open title={title} width={width} onClose={onClose}>
      {/* 紧凑高度：确认文案通常一两行，不受 208px 最小高度约束 */}
      <div className="modal-form modal-form--compact">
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
