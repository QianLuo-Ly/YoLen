import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { io } from 'socket.io-client';
import type { SocketIoMessage, SocketIoStatus } from '@shared/types';
import { loadEnvVars, resolveEnvText } from '../../utils/store';
import { useBoundedMessages } from '../../hooks/useBoundedMessages';
import { useDebouncedPersist } from '@/hooks/useDebouncedPersist';

interface Props {
  url: string;
  onChange: (patch: { url?: string }) => void;
}

/** 连接生命周期事件（handleConnect 内固定绑定；不参与订阅区过滤） */
const LIFECYCLE_EVENTS = ['connect', 'disconnect', 'connect_error'];
/** 默认绑定的数据事件（服务端 emit 即展示；订阅区可增删） */
const DEFAULT_DATA_EVENTS = ['message', 'error'];

/**
 * Socket.IO 面板：URL + 连接/断开 + 订阅事件 + 发送事件，消息列表展示。
 * 使用 socket.io-client（渲染层直连，无需主进程转发）。
 */
export function SocketIoPanel({ url, onChange }: Props) {
  const [status, setStatus] = useState<SocketIoStatus>('idle');
  // 消息列表有上限（超出丢弃最旧），避免长连接下无限增长
  const {
    messages,
    append: appendMessage,
    reset: resetMessages
  } = useBoundedMessages<SocketIoMessage>();
  const [error, setError] = useState<string | null>(null);
  const [subscribeEvents, setSubscribeEvents] = useState<string[]>(['message']);
  const [eventDraft, setEventDraft] = useState('');
  const [sendEvent, setSendEvent] = useState('message');
  const [sendData, setSendData] = useState('');
  const socketRef = useRef<Socket | null>(null);
  // 自增消息序号：供稳定 key 使用（消息列表为追加型，index key 在并发/替换时可能错位）
  const msgSeqRef = useRef(0);
  // URL 本地即时编辑 + 防抖持久化：此前逐键 onChange → saveRequest
  //（全量请求数组重新加密 + 双写 + 事件广播），长 URL 输入时明显卡顿
  const [urlDraft, setUrlDraft] = useState(url);
  const persistUrl = useDebouncedPersist<string>((next) => onChange({ url: next }));

  // 断开时清理
  useEffect(
    () => () => {
      socketRef.current?.disconnect();
    },
    []
  );

  const push = useCallback(
    (m: Omit<SocketIoMessage, 'time'>) =>
      appendMessage({ ...m, time: Date.now(), seq: ++msgSeqRef.current }),
    [appendMessage]
  );

  const handleConnect = () => {
    if (!urlDraft.trim()) {
      setError('请输入 Socket.IO 地址');
      return;
    }
    setError(null);
    resetMessages();
    setStatus('connecting');
    // 复用连接前先断开旧实例：连接失败的 socket 会持续自动重连，不断开就泄漏（每点一次连接多一个）
    socketRef.current?.disconnect();
    const vars = loadEnvVars();
    // 显式关闭自动重连：默认 attempts=Infinity，服务端断开后 socket 在后台无限重试，
    // 消息列表自行增长、状态在「已断开/错误」间闪跳，与「停止就是停止」的面板语义冲突
    // （重连交给用户手点「连接」，与 WS/SSE 面板行为一致）
    const socket = io(resolveEnvText(urlDraft.trim(), vars), {
      transports: ['websocket'],
      reconnection: false
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setStatus('open');
      push({ direction: 'receive', event: 'connect', data: 'connected' });
    });
    socket.on('disconnect', (reason) => {
      setStatus('closed');
      push({ direction: 'receive', event: 'disconnect', data: String(reason) });
    });
    socket.on('connect_error', (err) => {
      setStatus('error');
      setError(`连接失败：${err.message}`);
      push({ direction: 'receive', event: 'connect_error', data: err.message });
    });
    // 数据事件默认绑定：message / error 是服务端最常见的 emit 目标，
    // 之前只显示在订阅区却无人绑定，「服务端发 message 界面永远收不到」
    for (const ev of DEFAULT_DATA_EVENTS) {
      socket.on(ev, (data: unknown) =>
        push({
          direction: 'receive',
          event: ev,
          data: typeof data === 'string' ? data : JSON.stringify(data, null, 2)
        })
      );
    }
  };

  // 订阅事件增删：连接后新增/移除事件实时生效（不用重连；生命周期与默认数据事件由 handleConnect 单独处理）
  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || status !== 'open') return;
    const bound = new Set([...LIFECYCLE_EVENTS, ...DEFAULT_DATA_EVENTS]);
    const custom = subscribeEvents.filter((ev) => !bound.has(ev));
    // 为每个自定义事件绑定独立监听（事件名在闭包内捕获）
    const offs = custom.map((ev) => {
      const fn = (data: unknown) =>
        push({
          direction: 'receive',
          event: ev,
          data: typeof data === 'string' ? data : JSON.stringify(data, null, 2)
        });
      socket.on(ev, fn);
      return () => socket.off(ev, fn);
    });
    return () => {
      for (const off of offs) off();
    };
  }, [subscribeEvents, status, push]);

  const handleDisconnect = () => {
    socketRef.current?.disconnect();
    socketRef.current = null;
    setStatus('closed');
  };

  const handleSend = () => {
    const socket = socketRef.current;
    if (!socket || status !== 'open') {
      setError('请先连接');
      return;
    }
    if (!sendEvent.trim()) {
      setError('请输入发送的事件名');
      return;
    }
    setError(null);
    let payload: unknown = sendData;
    if (sendData.trim()) {
      try {
        payload = JSON.parse(sendData);
      } catch {
        // 非 JSON 按字符串发送
      }
    }
    socket.emit(sendEvent.trim(), payload);
    push({
      direction: 'send',
      event: sendEvent.trim(),
      data: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    });
  };

  const addSubscribeEvent = () => {
    const name = eventDraft.trim();
    if (!name) return;
    if (subscribeEvents.includes(name)) return;
    setSubscribeEvents((prev) => [...prev, name]);
    setEventDraft('');
  };

  return (
    <div className="sse-panel">
      <div className="request-bar">
        <input
          className="request-url"
          value={urlDraft}
          placeholder="https://example.com (socket.io 服务地址)"
          spellCheck={false}
          onChange={(e) => {
            setUrlDraft(e.target.value);
            persistUrl.schedule(e.target.value);
          }}
        />
        {status === 'open' || status === 'connecting' ? (
          <button className="btn-danger-text" onClick={handleDisconnect}>
            断开
          </button>
        ) : (
          <button className="btn-send" onClick={handleConnect}>
            连接
          </button>
        )}
      </div>

      {/* 渲染层直连提示：未走主进程转发，跨域连接受浏览器 CORS 限制 */}
      <p className="socketio-note" style={{ fontSize: 12, color: 'var(--fg-dim)' }}>
        渲染层直连，受浏览器 CORS 限制；跨域失败时可改用 HTTP 面板（主进程转发无 CORS）。
      </p>

      {/* 订阅事件 */}
      <div className="socketio-sub">
        <span className="socketio-sub-label">订阅事件</span>
        {subscribeEvents.map((ev) => (
          <button
            key={ev}
            className="socketio-event-chip"
            onClick={() => setSubscribeEvents((prev) => prev.filter((e) => e !== ev))}
            title="点击移除"
          >
            {ev} ✕
          </button>
        ))}
        <input
          className="text-input socketio-sub-input"
          value={eventDraft}
          placeholder="+ 事件名"
          spellCheck={false}
          onChange={(e) => setEventDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') addSubscribeEvent();
          }}
        />
      </div>

      {/* 发送区 */}
      <div className="socketio-send">
        <input
          className="request-url socketio-send-event"
          value={sendEvent}
          placeholder="事件名"
          spellCheck={false}
          onChange={(e) => setSendEvent(e.target.value)}
        />
        <input
          className="request-url"
          value={sendData}
          placeholder="数据（JSON 或文本）"
          spellCheck={false}
          onChange={(e) => setSendData(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleSend();
          }}
        />
        <button className="btn-send" onClick={handleSend}>
          发送
        </button>
      </div>

      <div className="sse-meta">
        <span className={`sse-status sse-status--${status}`}>
          {status === 'idle'
            ? '未连接'
            : status === 'connecting'
              ? '连接中…'
              : status === 'open'
                ? '已连接'
                : status === 'closed'
                  ? '已断开'
                  : '错误'}
        </span>
        <span className="response-detail">{messages.length} 条消息</span>
      </div>
      {error && <div className="db-error">{error}</div>}

      <div className="sse-messages">
        {messages.length === 0 && (
          <div className="response-placeholder">连接后收发 Socket.IO 事件</div>
        )}
        {messages.map((m) => (
          <div
            className={`sse-message${m.direction === 'send' ? ' sse-message--send' : ''}`}
            key={m.seq ?? `${m.time}-${m.event}`}
          >
            <span className="sse-message-event">{m.event}</span>
            <pre className="sse-message-data">{m.data}</pre>
          </div>
        ))}
      </div>
    </div>
  );
}
