import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ApiResponseResult } from '@shared/types';

interface Props {
  result: ApiResponseResult | null;
  loading: boolean;
}

/** 轻量 JSON 语法高亮：把格式化文本拆成带颜色的 token */
function highlightJson(text: string): ReactNode[] {
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|[{}[\],]/g;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) {
      // 字符串；后跟冒号则是键名
      out.push(
        <span key={i++} className={m[2] ? 'tok-key' : 'tok-string'}>
          {m[1]}
        </span>
      );
      if (m[2])
        out.push(
          <span key={i++} className="tok-punct">
            {m[2]}
          </span>
        );
    } else if (m[3]) {
      out.push(
        <span key={i++} className={m[3] === 'null' ? 'tok-null' : 'tok-bool'}>
          {m[3]}
        </span>
      );
    } else if (m[4]) {
      out.push(
        <span key={i++} className="tok-number">
          {m[4]}
        </span>
      );
    } else {
      out.push(
        <span key={i++} className="tok-punct">
          {m[0]}
        </span>
      );
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** 格式化响应体；是 JSON 则美化 + 高亮，否则原样返回 */
function renderBody(text: string): ReactNode {
  let pretty: string;
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
  return highlightJson(pretty);
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** 响应面板：状态 / 耗时 / 大小 + Body / Headers */
export function ResponseView({ result, loading }: Props) {
  const [tab, setTab] = useState<'body' | 'headers'>('body');

  if (loading) {
    return <div className="response-placeholder">请求发送中…</div>;
  }
  if (!result) {
    return <div className="response-placeholder">填写请求后点击「发送」查看响应</div>;
  }

  const statusClass = result.ok
    ? result.status < 300
      ? 'ok'
      : result.status < 500
        ? 'warn'
        : 'err'
    : 'err';
  const headerCount = Object.keys(result.headers).length;

  return (
    <div className="response">
      <div className="response-meta">
        <span className={`response-status ${statusClass}`}>
          {result.ok ? result.status : 'ERR'}
        </span>
        <span className="response-status-text">{result.statusText || result.error}</span>
        <span className="response-detail">耗时：{result.durationMs} ms</span>
        <span className="response-detail">{formatSize(result.sizeBytes)}</span>
      </div>

      <div className="request-tabs">
        <button
          className={`request-tab${tab === 'body' ? ' active' : ''}`}
          onClick={() => setTab('body')}
        >
          Body
        </button>
        <button
          className={`request-tab${tab === 'headers' ? ' active' : ''}`}
          onClick={() => setTab('headers')}
        >
          Headers ({headerCount})
        </button>
      </div>

      {tab === 'body' ? (
        <pre className="response-body">
          {result.bodyText ? renderBody(result.bodyText) : '(空响应体)'}
        </pre>
      ) : (
        <div className="response-headers">
          {headerCount === 0 && <div className="kv-empty">无响应头</div>}
          {Object.entries(result.headers).map(([key, value]) => (
            <div className="response-header-row" key={key}>
              <span className="response-header-key">{key}</span>
              <span className="response-header-value">{value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
