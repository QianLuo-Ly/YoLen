import { useState } from 'react';
import type { ApiRequestBody, ApiResponseResult, KeyValuePair } from '@shared/types';
import { KeyValueTable } from './KeyValueTable';
import { ResponseView } from './ResponseView';
import { loadEnvVars, resolveEnvText } from '../store';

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

  // body.content 约定为 JSON.stringify({ query, variables })，兼容保存/恢复
  const parseStored = (): { query: string; variables: string } => {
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
  };
  const stored = parseStored();
  const [query, setQuery] = useState(stored.query);
  const [variables, setVariables] = useState(stored.variables);

  const persist = (q: string, v: string) => {
    const payload: Record<string, unknown> = { query: q };
    if (v.trim()) {
      try {
        payload.variables = JSON.parse(v);
      } catch {
        // variables 非法时仅存 query
      }
    }
    onChange({ body: { type: 'json', content: JSON.stringify(payload) } });
  };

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
        <label className="setting-field">
          <span className="setting-field-label">Query</span>
          <textarea
            className="curl-textarea"
            value={query}
            placeholder={'query {\n  users {\n    id\n    name\n  }\n}'}
            spellCheck={false}
            onChange={(e) => {
              setQuery(e.target.value);
              persist(e.target.value, variables);
            }}
          />
        </label>
        <label className="setting-field">
          <span className="setting-field-label">Variables</span>
          <textarea
            className="curl-textarea"
            value={variables}
            placeholder={'{\n  "id": 1\n}'}
            spellCheck={false}
            onChange={(e) => {
              setVariables(e.target.value);
              persist(query, e.target.value);
            }}
          />
        </label>
      </div>

      <div className="request-tab-content">
        <KeyValueTable
          pairs={headers}
          onChange={(next) => onChange({ headers: next })}
          keyPlaceholder="Header 名"
          valuePlaceholder="值"
        />
      </div>

      {error && <div className="db-error">{error}</div>}
      <ResponseView result={result} loading={loading} />
    </div>
  );
}
