import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ApiResponseResult } from '@shared/types';
import { formatSize } from '@/utils/format';
import { EmptyState } from '@/components/ui/EmptyState';
import { ToolButton } from '@/components/ui/Toolbar';
import { CopyIcon } from '@/components/icons';
import { copyTextWithToast } from '@/utils/clipboard';

interface Props {
  result: ApiResponseResult | null;
  loading: boolean;
}

/** JSON 高亮渲染的最大 token 数（超出截断并提示，避免大 JSON 每 token 一个 span 拖垮渲染） */
const MAX_RENDER_TOKENS = 5000;
/** pretty-print 的文本长度阈值：超出直接显示原文，避免对超大 JSON 全量 parse+stringify 卡顿 UI */
const MAX_PRETTY_LEN = 1024 * 1024;

/** 轻量 JSON 语法高亮：把格式化文本拆成带颜色的 token；token 数超上限时截断并提示 */
function highlightJson(text: string): ReactNode[] {
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|[{}[\],]/g;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (i >= MAX_RENDER_TOKENS) break;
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
  if (i >= MAX_RENDER_TOKENS && last < text.length) {
    out.push(
      <span
        key="truncated"
        style={{ color: 'var(--fg-dim)', fontStyle: 'italic' }}
      >{`\n…（JSON 过大，仅渲染前 ${MAX_RENDER_TOKENS} 个片段）`}</span>
    );
  } else if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
}

/** 格式化响应体；是 JSON 则美化 + 高亮，否则原样返回。超大文本跳过美化（防 parse+stringify 卡顿） */
function renderBody(text: string): ReactNode {
  if (text.length > MAX_PRETTY_LEN) {
    return text;
  }
  let pretty: string;
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
  return highlightJson(pretty);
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
        {/* Body 选中且响应体非空时提供「复制报文」：贴在标签行右端，不占正文空间 */}
        {tab === 'body' && result.bodyText && (
          <ToolButton
            icon={CopyIcon}
            title="复制返回报文到剪贴板"
            className="response-copy-btn"
            onClick={() => void copyTextWithToast(result.bodyText, '已复制返回报文')}
          >
            复制
          </ToolButton>
        )}
      </div>

      {tab === 'body' ? (
        <pre className="response-body">
          {result.bodyText ? renderBody(result.bodyText) : '(空响应体)'}
        </pre>
      ) : (
        <div className="response-headers">
          {headerCount === 0 && <EmptyState variant="hint" title="无响应头" />}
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
