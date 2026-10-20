import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

interface ModalProps {
  open: boolean;
  title?: string;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  /** 点击遮罩是否关闭（默认 false，防止误触丢失已填写内容） */
  closeOnOverlayClick?: boolean;
  /** 追加到 .modal 的额外类名（用于单个弹窗的尺寸定制，如固定高度） */
  className?: string;
}

/** 可聚焦元素选择器（Tab 焦点循环用） */
const FOCUSABLE = 'button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * 通用模态对话框：遮罩 + 居中卡片 + Esc 关闭 + 焦点管理
 * （打开时焦点移入弹窗、Tab 困在弹窗内循环、关闭后焦点恢复触发元素）。
 */
export function Modal({
  open,
  title,
  width = 520,
  onClose,
  children,
  closeOnOverlayClick = false,
  className
}: ModalProps) {
  // ref 稳定化 onClose：调用方传内联箭头时避免 Esc 监听每次渲染重绑。
  // 渲染后同步（effect 内更新 ref，符合 react-hooks/refs 规则）
  const onCloseRef = useRef(onClose);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    // 记录打开前的焦点元素，关闭时恢复（键盘/读屏用户操作位置不丢）
    const prevFocus = document.activeElement as HTMLElement | null;
    // 焦点移入弹窗容器（后续 Tab 从第一个可聚焦元素开始）
    dialog?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialog) {
        // 焦点陷阱：Tab 在弹窗内循环，阻止走到背景内容
        const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (el) => !el.hasAttribute('disabled')
        );
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="modal-overlay"
      onClick={() => {
        if (closeOnOverlayClick) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`modal${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          {title && <h2 id={titleId}>{title}</h2>}
          <button className="modal-close" title="关闭" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
