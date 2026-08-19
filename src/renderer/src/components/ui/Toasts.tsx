import { useEffect, useRef, useState } from 'react';
import { TOAST_EVENT, type ToastItem } from '@/utils/toast';
import { CheckIcon, CloseIcon } from '@/components/icons';

const TOAST_DURATION = 2500;
/** 错误提示停留更久，便于阅读/复制（如上传失败的详细信息） */
const TOAST_ERROR_DURATION = 6000;

/** 全局 toast 容器：订阅 TOAST_EVENT，自动过期移除（无手动关闭按钮） */
export function Toasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // 收集过期定时器：卸载时统一清理，防 setState 落在卸载后的组件上
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    const onToast = (e: Event) => {
      const { message, type } = (e as CustomEvent).detail as {
        message: string;
        type: 'success' | 'error';
      };
      const id = Date.now() + Math.random();
      setToasts((prev) => [...prev, { id, message, type }]);
      const timer = window.setTimeout(
        () => {
          setToasts((prev) => prev.filter((t) => t.id !== id));
        },
        type === 'error' ? TOAST_ERROR_DURATION : TOAST_DURATION
      );
      timersRef.current.push(timer);
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => {
      window.removeEventListener(TOAST_EVENT, onToast);
      for (const timer of timersRef.current) window.clearTimeout(timer);
      timersRef.current = [];
    };
  }, []);

  return (
    <div className="toast-container" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.type}`}>
          <span className="toast-icon">
            {t.type === 'success' ? (
              <CheckIcon size={14} strokeWidth={2} />
            ) : (
              <CloseIcon size={14} strokeWidth={2} />
            )}
          </span>
          <span className="toast-message">{t.message}</span>
        </div>
      ))}
    </div>
  );
}
