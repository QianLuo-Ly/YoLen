import { useEffect, useRef, useState } from 'react';
import { TOAST_EVENT, type ToastItem } from '@/utils/toast';
import { CheckIcon, CloseIcon } from '@/components/icons';

const TOAST_DURATION = 2500;
/** 错误提示停留更久，便于阅读/复制（如上传失败的详细信息） */
const TOAST_ERROR_DURATION = 6000;
/**
 * 同屏最多保留的提示条数。
 * 批量操作（导出/导入/批量删除）可能一次触发十几条：不设上限会铺满整个窗口、遮住按钮，
 * 而且最新的一条往往才是用户需要看的那条。超出时丢弃最早的。
 */
const MAX_VISIBLE_TOASTS = 4;

/** 全局 toast 容器：订阅 TOAST_EVENT，自动过期移除（无手动关闭按钮） */
export function Toasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // 定时器按 id 记账：卸载时统一清理（防 setState 落在卸载后的组件上），
  // 触发后自行摘除（防长会话里数组无界增长）
  const timersRef = useRef(new Map<number, number>());

  useEffect(() => {
    const timers = timersRef.current;
    const onToast = (e: Event) => {
      const { message, type } = (e as CustomEvent).detail as {
        message: string;
        type: 'success' | 'error';
      };
      const id = Date.now() + Math.random();
      setToasts((prev) =>
        prev.length >= MAX_VISIBLE_TOASTS
          ? [...prev.slice(prev.length - MAX_VISIBLE_TOASTS + 1), { id, message, type }]
          : [...prev, { id, message, type }]
      );
      const timer = window.setTimeout(
        () => {
          timers.delete(id);
          setToasts((prev) => prev.filter((t) => t.id !== id));
        },
        type === 'error' ? TOAST_ERROR_DURATION : TOAST_DURATION
      );
      timers.set(id, timer);
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => {
      window.removeEventListener(TOAST_EVENT, onToast);
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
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
