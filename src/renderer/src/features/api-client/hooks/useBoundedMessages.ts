import { useCallback, useState } from 'react';

/** 实时面板消息列表上限（超出丢弃最旧，避免长连接下内存/渲染无限增长） */
export const MAX_PANEL_MESSAGES = 1000;

/**
 * 有上限的消息列表：append 追加新消息并丢弃最旧，保持长度 ≤ max。
 * WebSocket / SSE / Socket.IO 三个实时面板共用，替代无上限的无限 append。
 */
export function useBoundedMessages<T>(max = MAX_PANEL_MESSAGES) {
  const [messages, setMessages] = useState<T[]>([]);
  const append = useCallback(
    (message: T) => {
      setMessages((prev) => [...prev.slice(-(max - 1)), message]);
    },
    [max]
  );
  const reset = useCallback(() => setMessages([]), []);
  return { messages, append, reset };
}
