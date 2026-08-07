import { useEffect } from 'react';
import type { ReactNode } from 'react';

interface ModalProps {
  open: boolean;
  title?: string;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  /** 点击遮罩是否关闭（默认 false，防止误触丢失已填写内容） */
  closeOnOverlayClick?: boolean;
}

/** 通用模态对话框：遮罩 + 居中卡片 + Esc 关闭 */
export function Modal({
  open,
  title,
  width = 520,
  onClose,
  children,
  closeOnOverlayClick = false
}: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-overlay"
      onClick={() => {
        if (closeOnOverlayClick) onClose();
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          {title && <h2>{title}</h2>}
          <button className="modal-close" title="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
