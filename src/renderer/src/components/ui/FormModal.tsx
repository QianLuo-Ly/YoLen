import type { ReactNode } from 'react';
import { Modal } from './Modal';
import { ModalActions } from './ModalActions';

export interface FormModalProps {
  title: string;
  width?: number;
  onClose: () => void;
  onSubmit: () => void;
  submitLabel: string;
  /** 提交中：禁用确认按钮并显示 busyLabel（默认同 submitLabel） */
  busy?: boolean;
  busyLabel?: string;
  submitDisabled?: boolean;
  error?: string | null;
  cancelLabel?: string;
  /** 附加按钮（如「测试连接」） */
  extra?: ReactNode;
  /** 单输入弹窗时传 true，去掉 modal-form 的 208px 最小高度约束 */
  compact?: boolean;
  /** 隐藏确认按钮（如纯提示分支） */
  hideSubmit?: boolean;
  /** 确认按钮样式：send（默认）| save | danger */
  confirmVariant?: 'send' | 'save' | 'danger';
  children: ReactNode;
}

/**
 * 轻量表单弹窗壳：Modal + modal-form + error + ModalActions。
 * 内部处理 Enter 提交（textarea 除外），空值/提交中自动禁用确认按钮。
 */
export function FormModal({
  title,
  width = 440,
  onClose,
  onSubmit,
  submitLabel,
  busy,
  busyLabel,
  submitDisabled,
  error,
  cancelLabel,
  extra,
  compact,
  hideSubmit,
  confirmVariant = 'send',
  children
}: FormModalProps) {
  return (
    <Modal open title={title} width={width} onClose={onClose}>
      <div
        className={`modal-form${compact ? ' modal-form--compact' : ''}`}
        onKeyDown={(e) => {
          if (
            e.key === 'Enter' &&
            (e.target as HTMLElement).tagName !== 'TEXTAREA' &&
            !(submitDisabled || busy)
          ) {
            onSubmit();
          }
        }}
      >
        {children}
        {error && <div className="modal-error">{error}</div>}
      </div>
      <ModalActions
        onCancel={onClose}
        onConfirm={hideSubmit ? undefined : onSubmit}
        confirmLabel={submitLabel}
        confirmVariant={confirmVariant}
        busy={busy}
        busyLabel={busyLabel}
        confirmDisabled={submitDisabled}
        cancelLabel={cancelLabel}
        extra={extra}
      />
    </Modal>
  );
}
