import { useState } from 'react';
import type { ApiRequestBody, ApiResponseResult, KeyValuePair } from '@shared/types';
import { KeyValueTable } from './KeyValueTable';
import { ResponseView } from './ResponseView';
import { loadEnvVars, resolveEnvText } from '../store';
import { FormField } from '@/components/ui/FormField';
import { useDebouncedPersist } from '../hooks/useDebouncedPersist';

interface Props {
  url: string;
  headers: KeyValuePair[];
  body: ApiRequestBody;
  onChange: (patch: { url?: string; headers?: KeyValuePair[]; body?: ApiRequestBody }) => void;
}

/** GraphQL 面板：URL + Query + Variables + Headers，发送 = POST JSON（复用主进程 HTTP 能力） */
export function GraphqlPanel({ url, headers, body, onChange }: Props) {
  const [result, setResult] = useState<ApiResponseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // body.content 约定为 JSON.stringify({ query, variables })，兼容保存/恢复。
  // 仅首次渲染解析一次（后续编辑由本地 state 维护，不需要 useMemo 重复解析）
  const [initial] = useState(() => {
    try {
      const parsed = JSON.parse(body.content || '{}');
      if (parsed && typeof parsed === 'object') {
        return {
          query: typeof parsed.query === 'string' ? parsed.query : '',
          variables: parsed.variables != null ? JSON.stringify(parsed.variables, null, 2) : ''
        };
      }
    } catch {
      // 旧内容按纯 query 处理
    }
    return { query: body.content, variables: '' };
  });
  const [query, setQuery] = useState(initial.query);
  const [variables, setVariables] = useState(initial.variables);

  // 防抖持久化：敲字符只更新本地 state，500ms 后批量写一次
  // （每键立即 saveRequest = 全量读+加密写盘+事件广播，tab 多/内容大时卡顿）
  const persistBody = useDebouncedPersist<{ q: string; v: string }>(({ q, v }) => {
    const payload: Record<string, unknown> = { query: q };
    if (v.trim()) {
      try {
        payload.variables = JSON.parse(v);
      } catch {
        // variables 非法时仅存 query
      }
    }
    onChange({ body: { type: 'json', content: JSON.stringify(payload) } });
  });
  // Headers 编辑同样防抖（避免逐键触发全量加密写盘）
  const persistHeaders = useDebouncedPersist<KeyValuePair[]>((next) => onChange({ headers: next }));

  const handleSend = async () => {
    if (!url.trim()) {
      setError('请输入 GraphQL 端点 URL');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const vars = loadEnvVars();
      const payload: Record<string, unknown> = { query };
      if (variables.trim()) {
        payload.variables = JSON.parse(variables);
      }
      const res = await window.yolen.sendApiRequest({
        method: 'POST',
        url: resolveEnvText(url.trim(), vars),
        params: [],
        headers: headers.map((h) => ({
          ...h,
          key: resolveEnvText(h.key, vars),
          value: resolveEnvText(h.value, vars)
        })),
        body: { type: 'json', content: JSON.stringify(payload) }
      });
      setResult(res);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="graphql-panel">
      <div className="request-bar">
        <input
          className="request-url"
          value={url}
          placeholder="https://api.example.com/graphql"
          spellCheck={false}
          onChange={(e) => onChange({ url: e.target.value })}
        />
        <button className="btn-send" disabled={loading} onClick={() => void handleSend()}>
          {loading ? '发送中…' : '发送'}
        </button>
      </div>

      <div className="graphql-grid">
        <FormField label="Query">
          <textarea
            className="curl-textarea"
            value={query}
            placeholder={'query {\n  users {\n    id\n    name\n  }\n}'}
            spellCheck={false}
            onChange={(e) => {
              setQuery(e.target.value);
              persistBody.schedule({ q: e.target.value, v: variables });
            }}
          />
        </FormField>
        <FormField label="Variables">
          <textarea
            className="curl-textarea"
            value={variables}
            placeholder={'{\n  "id": 1\n}'}
            spellCheck={false}
            onChange={(e) => {
              setVariables(e.target.value);
              persistBody.schedule({ q: query, v: e.target.value });
            }}
          />
        </FormField>
      </div>

      <div className="request-tab-content">
        <KeyValueTable
          pairs={headers}
          onChange={(next) => persistHeaders.schedule(next)}
          keyPlaceholder="Header 名"
          valuePlaceholder="值"
        />
      </div>

      {error && <div className="db-error">{error}</div>}
      <ResponseView result={result} loading={loading} />
    </div>
  );
}
