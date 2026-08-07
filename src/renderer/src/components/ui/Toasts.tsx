import { useEffect, useState } from 'react';
import { TOAST_EVENT, type ToastItem } from '@/utils/toast';
import { CheckIcon, CloseIcon } from '@/components/icons';

const TOAST_DURATION = 2500;

/** 全局 toast 容器：订阅 TOAST_EVENT，自动过期移除（无手动关闭按钮） */
export function Toasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  useEffect(() => {
    const onToast = (e: Event) => {
      const { message, type } = (e as CustomEvent).detail as { message: string; type: 'success' | 'error' };
      const id = Date.now() + Math.random();
      setToasts((prev) => [...prev, { id, message, type }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, TOAST_DURATION);
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => window.removeEventListener(TOAST_EVENT, onToast);
  }, []);

  return (
    <div className="toast-container" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.type}`}>
          <span className="toast-icon">
            {t.type === 'success' ? <CheckIcon size={14} strokeWidth={2} /> : <CloseIcon size={14} strokeWidth={2} />}
          </span>
          <span className="toast-message">{t.message}</span>
        </div>
      ))}
    </div>
  );
}
