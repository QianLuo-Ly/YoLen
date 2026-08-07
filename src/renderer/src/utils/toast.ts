/** 全局轻提示（toast）：短消息自动消失，无需手动关闭 */

export interface ToastItem {
  id: number;
  message: string;
  type: 'success' | 'error';
}

/** toast 事件（detail: { message, type }） */
export const TOAST_EVENT = 'yolen:toast';

/** 触发一条 toast 提示（约 2.5s 后自动消失） */
export function showToast(message: string, type: 'success' | 'error' = 'success'): void {
  window.dispatchEvent(
    new CustomEvent(TOAST_EVENT, { detail: { message, type } })
  );
}
