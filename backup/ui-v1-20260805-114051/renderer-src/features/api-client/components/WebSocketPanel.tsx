import { useEffect, useRef, useState } from 'react';
import type {
  ApiRequestItem,
  WebSocketEvent,
  WebSocketMessage,
  WebSocketStatus
} from '@shared/types';

const STATUS_LABEL: Record<WebSocketStatus, string> = {
  idle: '未连接',
  connecting: '连接中…',
  open: '已连接',
  closed: '已断开',
  error: '连接错误'
};

/** WebSocket 面板：连接状态 / 消息列表 / 发送 */
export function WebSocketPanel({ request }: { request: ApiRequestItem }) {
  const [status, setStatus] = useState<WebSocketStatus>('idle');
  const [messages, setMessages] = useState<WebSocketMessage[]>([]);
  const [input, setInput] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const unsubscribe = window.yolen.onWebSocketEvent((event: WebSocketEvent) => {
      if (event.status === 'error') {
        setStatus('error');
      } else if (event.message !== undefined) {
        setMessages((prev) => [
          ...prev,
          { direction: 'receive', data: event.message as string, time: event.time }
        ]);
        setStatus('open');
      } else {
        setStatus(event.status);
      }
    });
    // 面板卸载时断开连接
    return () => {
      unsubscribe();
      window.yolen.closeWebSocket();
    };
  }, []);

  // 新消息自动滚动到底部
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages]);

  const handleConnect = () => {
    setMessages([]);
    window.yolen.connectWebSocket(request.url);
  };

  const handleSend = () => {
    if (!input || status !== 'open') return;
    window.yolen.sendWebSocket(input);
    setMessages((prev) => [...prev, { direction: 'send', data: input, time: Date.now() }]);
    setInput('');
  };

  return (
    <div className="ws-panel">
      <div className="ws-bar">
        <span className="ws-url" title={request.url}>
          {request.url || '(未设置地址)'}
        </span>
        <span className={`ws-status ${status}`}>{STATUS_LABEL[status]}</span>
        {status === 'open' ? (
          <button className="btn-save" onClick={() => window.yolen.closeWebSocket()}>
            断开
          </button>
        ) : (
          <button className="btn-send" onClick={handleConnect} disabled={!request.url}>
            连接
          </button>
        )}
      </div>

      <div className="ws-messages" ref={listRef}>
        {messages.length === 0 && (
          <div className="kv-empty">连接后收发消息将显示在这里</div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`ws-msg ${m.direction}`}>
            <div className="ws-msg-meta">
              {m.direction === 'send' ? '发送' : '接收'} ·{' '}
              {new Date(m.time).toLocaleTimeString()}
            </div>
            <pre className="ws-msg-data">{m.data}</pre>
          </div>
        ))}
      </div>

      <div className="ws-input-bar">
        <input
          className="request-url"
          value={input}
          placeholder={status === 'open' ? '输入消息，Enter 发送' : '连接后才能发送'}
          disabled={status !== 'open'}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleSend();
          }}
        />
        <button className="btn-send" onClick={handleSend} disabled={status !== 'open' || !input}>
          发送
        </button>
      </div>
    </div>
  );
}
