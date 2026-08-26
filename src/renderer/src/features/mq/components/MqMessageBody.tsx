import { useState } from 'react';
import { formatMessageBody } from './mqFormat';

/** 渲染层大消息体截断阈值：数 MB 消息体全量进 <pre> 会卡渲染，超过则先展示前缀 + 「显示全部」 */
const MAX_BODY_CHARS = 200_000;

/**
 * 消息体渲染：JSON 格式化或纯文本。
 * isJson 由 mqFormat 以 JSON.parse 成功判定（源消息本身是格式化 JSON 时也加样式）。
 * 大消息体（>200KB）截断展示，点击「显示全部」展开（展开状态组件内记忆）。
 */
export function MqMessageBody({ body, format }: { body: string; format?: 'json' | 'text' }) {
  const [expanded, setExpanded] = useState(false);
  const { content, isJson } = formatMessageBody(body, format);
  const tooLarge = content.length > MAX_BODY_CHARS;
  const shown = !expanded && tooLarge ? `${content.slice(0, MAX_BODY_CHARS)}…` : content;
  return (
    <>
      <pre className={`mq-msg-body${isJson ? ' mq-msg-json' : ''}`}>{shown}</pre>
      {tooLarge && (
        <button
          className="mq-msg-expand"
          onClick={() => setExpanded((v) => !v)}
          title={expanded ? '收起消息体' : '消息体较大，展开查看全部内容'}
          style={{
            margin: '0 10px 8px',
            padding: '2px 10px',
            border: '1px solid var(--border)',
            borderRadius: 4,
            background: 'var(--bg-card)',
            color: 'var(--accent)',
            fontSize: 11,
            cursor: 'pointer'
          }}
        >
          {expanded ? '收起' : `显示全部（约 ${Math.ceil(content.length / 1024)} KB）`}
        </button>
      )}
    </>
  );
}
