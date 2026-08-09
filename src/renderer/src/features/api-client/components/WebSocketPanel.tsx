import { useEffect, useRef, useState } from 'react';
import { EmptyState } from '@/components/ui/EmptyState';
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

/** 生成面板唯一的连接标识（组件生命周期内稳定） */
function createConnId(): string {
  return `ws_${crypto.randomUUID()}`;
}

/** WebSocket 面板：连接状态 / 消息列表 / 发送（每个面板独立连接，多标签互不干扰） */
export function WebSocketPanel({ request }: { request: ApiRequestItem }) {
  const [status, setStatus] = useState<WebSocketStatus>('idle');
  const [messages, setMessages] = useState<WebSocketMessage[]>([]);
  const [input, setInput] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  // 挂载时生成一次，整个面板生命周期不变
  const connectionIdRef = useRef<string>(createConnId());

  useEffect(() => {
    const connectionId = connectionIdRef.current;
    const unsubscribe = window.yolen.onWebSocketEvent((event: WebSocketEvent) => {
      // 只处理本面板连接的事件
      if (event.connectionId !== connectionId) return;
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
      void window.yolen.closeWebSocket(connectionId).catch(() => {
        // 连接可能已关闭，忽略
      });
    };
  }, []);

  // 新消息自动滚动到底部
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages]);

  const handleConnect = () => {
    setMessages([]);
    void window.yolen.connectWebSocket(request.url, connectionIdRef.current).catch((e) => {
      console.error('[ws] connect failed', e);
      setStatus('closed');
    });
  };

  const handleDisconnect = () => {
    void window.yolen.closeWebSocket(connectionIdRef.current).catch(() => {
      // 连接可能已关闭，忽略
    });
    setStatus('closed');
  };

  const handleSend = () => {
    if (!input || status !== 'open') return;
    void window.yolen.sendWebSocket(connectionIdRef.current, input).catch(() => {
      // 发送失败由连接状态事件体现
    });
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
          <button className="btn-save" onClick={handleDisconnect}>
            断开
          </button>
        ) : (
          <button className="btn-send" onClick={handleConnect} disabled={!request.url}>
            连接
          </button>
        )}
      </div>

      <div className="ws-messages" ref={listRef}>
        {messages.length === 0 && <EmptyState variant="hint" title="连接后收发消息将显示在这里" />}
        {messages.map((m, i) => (
          <div key={i} className={`ws-msg ${m.direction}`}>
            <div className="ws-msg-meta">
              {m.direction === 'send' ? '发送' : '接收'} · {new Date(m.time).toLocaleTimeString()}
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
