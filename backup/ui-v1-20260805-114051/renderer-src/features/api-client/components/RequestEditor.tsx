import { useState } from 'react';
import type {
  ApiRequestBody,
  ApiRequestItem,
  ApiResponseResult,
  HttpMethod,
  KeyValuePair
} from '@shared/types';
import { Select, type SelectOption } from '@/components/ui/Select';
import { KeyValueTable } from './KeyValueTable';
import { BodyEditor } from './BodyEditor';
import { ResponseView } from './ResponseView';
import { deleteRequest, loadEnvVars, resolveEnvText, saveRequest, touchRequest } from '../store';

interface Props {
  request: ApiRequestItem;
}

type EditorTab = 'params' | 'headers' | 'body';

const METHOD_OPTIONS: SelectOption[] = (
  ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'] as HttpMethod[]
).map((m) => ({ value: m, label: m }));

const TABS: { key: EditorTab; label: string }[] = [
  { key: 'params', label: 'Params' },
  { key: 'headers', label: 'Headers' },
  { key: 'body', label: 'Body' }
];

/** 请求编辑器：方法 / URL / 发送 + Params / Headers / Body + 保存删除 */
export function RequestEditor({ request }: Props) {
  const [name, setName] = useState(request.name);
  const [method, setMethod] = useState<HttpMethod>(request.method);
  const [url, setUrl] = useState(request.url);
  const [params, setParams] = useState<KeyValuePair[]>(request.params);
  const [headers, setHeaders] = useState<KeyValuePair[]>(request.headers);
  const [body, setBody] = useState<ApiRequestBody>(request.body);
  const [tab, setTab] = useState<EditorTab>('params');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ApiResponseResult | null>(null);

  const handleSend = async () => {
    if (!url) return;
    setLoading(true);
    try {
      // 发送前将 {{key}} 环境变量占位符替换为实际值
      const vars = loadEnvVars();
      const resolved = {
        method,
        url: resolveEnvText(url, vars),
        params: params.map((p) => ({ ...p, value: resolveEnvText(p.value, vars) })),
        headers: headers.map((h) => ({ ...h, value: resolveEnvText(h.value, vars) })),
        body: {
          ...body,
          content:
            body.type === 'json' || body.type === 'text' ? resolveEnvText(body.content, vars) : body.content
        }
      };
      const res = await window.yolen.sendApiRequest(resolved);
      setResult(res);
      // 记录发送历史（成功或失败都记）
      touchRequest(request.id);
    } finally {
      setLoading(false);
    }
  };

  const handleSave = () => {
    saveRequest({
      id: request.id,
      kind: request.kind,
      name: name.trim() || '未命名请求',
      method,
      url,
      params,
      headers,
      body
    });
  };

  const handleDelete = () => {
    deleteRequest(request.id);
  };

  return (
    <div className="request-editor">
      <div className="request-bar">
        <input
          className="request-name"
          value={name}
          placeholder="请求名称"
          onChange={(e) => setName(e.target.value)}
        />
        <div className="request-method">
          <Select value={method} onChange={(v) => setMethod(v as HttpMethod)} options={METHOD_OPTIONS} ariaLabel="请求方法" />
        </div>
        <input
          className="request-url"
          value={url}
          placeholder="https://api.example.com/path"
          spellCheck={false}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button className="btn-send" disabled={loading || !url} onClick={handleSend}>
          {loading ? '发送中…' : '发送'}
        </button>
        <button className="btn-save" onClick={handleSave}>
          保存
        </button>
        <button className="btn-delete" title="删除请求" onClick={handleDelete}>
          删除
        </button>
      </div>

      <div className="request-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`request-tab${tab === t.key ? ' active' : ''}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="request-tab-content">
        {tab === 'params' && (
          <KeyValueTable pairs={params} onChange={setParams} keyPlaceholder="参数名" valuePlaceholder="值" />
        )}
        {tab === 'headers' && (
          <KeyValueTable pairs={headers} onChange={setHeaders} keyPlaceholder="Header 名" valuePlaceholder="值" />
        )}
        {tab === 'body' && <BodyEditor body={body} onChange={setBody} />}
      </div>

      <ResponseView result={result} loading={loading} />
    </div>
  );
}
