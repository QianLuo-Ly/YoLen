import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyValuePair, SseEvent, SseMessage, SseStatus } from '@shared/types';
import { KeyValueTable } from './KeyValueTable';
import { loadEnvVars, resolveEnvText } from '../store';

interface Props {
  url: string;
  headers: KeyValuePair[];
  onChange: (patch: { url?: string; headers?: KeyValuePair[] }) => void;
}

/** 生成面板唯一的连接标识（组件生命周期内稳定） */
function createConnId(): string {
  return `sse_${crypto.randomUUID()}`;
}

/**
 * SSE 面板：URL + Headers，开始/停止连接，流式展示 text/event-stream 消息。
 * 由主进程 fetch 流式转发（规避渲染进程 CORS），事件经 sse:event 推送；
 * 每个面板独立 connectionId，多标签互不干扰。
 */
export function SsePanel({ url, headers, onChange }: Props) {
  const [status, setStatus] = useState<SseStatus>('idle');
  const [messages, setMessages] = useState<SseMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  // 挂载时生成一次，整个面板生命周期不变
  const connectionIdRef = useRef<string>(createConnId());
  // 自增序号：消息追加型列表的稳定 key
  const msgSeqRef = useRef(0);

  // useMemo：activeHeaders 稳定引用，避免每次渲染重建导致 handleStart 的 memo 失效
  const activeHeaders = useMemo(
    () => headers.filter((h) => h.enabled && h.key.trim() !== ''),
    [headers]
  );

  // 订阅主进程事件推送（按 connectionId 过滤，多面板互不干扰）
  useEffect(() => {
    const connectionId = connectionIdRef.current;
    const unsubscribe = window.yolen.onSseEvent((event: SseEvent) => {
      if (event.connectionId !== connectionId) return;
      if (event.status === 'error') {
        setStatus('error');
        setError(event.error ?? '连接错误');
      } else if (event.message) {
        setMessages((prev) => [
          ...prev,
          { ...(event.message as SseMessage), seq: ++msgSeqRef.current }
        ]);
        setStatus('open');
      } else {
        setStatus(event.status);
      }
    });
    return () => {
      unsubscribe();
      // 面板卸载时断开连接
      void window.yolen.closeSse(connectionId).catch(() => {
        // 连接可能已关闭，忽略
      });
    };
  }, []);

  const handleStart = useCallback(async () => {
    if (!url.trim()) {
      setError('请输入 SSE 地址');
      return;
    }
    setError(null);
    setMessages([]);
    setStatus('connecting');
    try {
      const vars = loadEnvVars();
      const resolvedHeaders = activeHeaders.map((h) => ({
        ...h,
        key: resolveEnvText(h.key, vars),
        value: resolveEnvText(h.value, vars)
      }));
      await window.yolen.connectSse(
        resolveEnvText(url.trim(), vars),
        resolvedHeaders,
        connectionIdRef.current
      );
    } catch (e) {
      setStatus('error');
      setError(String(e instanceof Error ? e.message : e));
    }
  }, [url, activeHeaders]);

  const handleStop = useCallback(() => {
    void window.yolen.closeSse(connectionIdRef.current).catch(() => {
      // 连接可能已关闭，忽略
    });
    setStatus('closed');
  }, []);

  return (
    <div className="sse-panel">
      <div className="request-bar">
        <input
          className="request-url"
          value={url}
          placeholder="https://example.com/events"
          spellCheck={false}
          onChange={(e) => onChange({ url: e.target.value })}
        />
        {status === 'open' || status === 'connecting' ? (
          <button className="btn-danger-text" onClick={handleStop}>
            停止
          </button>
        ) : (
          <button className="btn-send" onClick={() => void handleStart()}>
            开始
          </button>
        )}
      </div>

      <div className="request-tab-content">
        <KeyValueTable
          pairs={headers}
          onChange={(next) => onChange({ headers: next })}
          keyPlaceholder="Header 名"
          valuePlaceholder="值"
        />
      </div>

      <div className="sse-meta">
        <span className={`sse-status sse-status--${status}`}>
          {status === 'idle'
            ? '未连接'
            : status === 'connecting'
              ? '连接中…'
              : status === 'open'
                ? '连接中（流式）'
                : status === 'closed'
                  ? '已断开'
                  : '错误'}
        </span>
        <span className="response-detail">{messages.length} 条消息</span>
      </div>
      {error && <div className="db-error">{error}</div>}

      <div className="sse-messages">
        {messages.length === 0 && (
          <div className="response-placeholder">点击「开始」接收服务端事件流</div>
        )}
        {messages.map((m) => (
          <div className="sse-message" key={m.seq ?? `${m.time}-${m.event}`}>
            <span className="sse-message-event">{m.event}</span>
            <pre className="sse-message-data">{m.data}</pre>
          </div>
        ))}
      </div>
    </div>
  );
}
