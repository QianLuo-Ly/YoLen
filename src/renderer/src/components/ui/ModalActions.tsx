import type { ReactNode } from 'react';

export interface ModalActionsProps {
  onCancel: () => void;
  /** 取消按钮文案，默认「取消」 */
  cancelLabel?: ReactNode;
  cancelDisabled?: boolean;
  onConfirm?: () => void;
  /** 确认按钮文案，默认「保存」 */
  confirmLabel?: ReactNode;
  /** 确认按钮样式：send（主要/创建）| save（保存）| danger（删除） */
  confirmVariant?: 'send' | 'save' | 'danger';
  /** 提交中：禁用并显示 busyLabel（默认同 confirmLabel） */
  busy?: boolean;
  busyLabel?: ReactNode;
  confirmDisabled?: boolean;
  /** 确认按钮悬停提示 */
  confirmTitle?: string;
  /** 按钮组最左侧的附加内容（如导出文件名） */
  before?: ReactNode;
  /** 附加按钮（如「测试连接」），位于取消按钮与确认按钮之间 */
  extra?: ReactNode;
}

/**
 * 弹窗底部操作栏：取消 + 确认（可选附加按钮），统一 modal-actions 骨架。
 * 顺序：before · 取消 · extra · 确认（取消恒在最左）。
 */
export function ModalActions({
  onCancel,
  cancelLabel = '取消',
  cancelDisabled,
  onConfirm,
  confirmLabel = '保存',
  confirmVariant = 'send',
  busy,
  busyLabel,
  confirmDisabled,
  confirmTitle,
  before,
  extra
}: ModalActionsProps) {
  const variantClass =
    confirmVariant === 'save'
      ? 'btn-save'
      : confirmVariant === 'danger'
        ? 'btn-danger-text'
        : 'btn-send';
  return (
    <div className="modal-actions">
      {before}
      <button className="btn-cancel" onClick={onCancel} disabled={cancelDisabled}>
        {cancelLabel}
      </button>
      {extra}
      {onConfirm && (
        <button
          className={variantClass}
          disabled={confirmDisabled || busy}
          title={confirmTitle}
          onClick={onConfirm}
        >
          {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
        </button>
      )}
    </div>
  );
}
