import { useState } from 'react';
import type { ApiItemKind, HttpMethod } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { Select, type SelectOption } from '@/components/ui/Select';
import {
  CurlIcon,
  GraphqlIcon,
  HttpIcon,
  SocketIoIcon,
  SseIcon,
  WebSocketIcon
} from '@/components/icons';
import { createBlankRequest, loadCollections, saveRequest } from '../store';
import { parseCurl } from '../curl';
import { METHOD_COLOR } from '../methodColor';

interface Props {
  onClose: (id?: string) => void;
}

type NewKind = 'http' | 'websocket' | 'sse' | 'graphql' | 'socketio' | 'curl';

const KIND_CARDS: {
  key: NewKind;
  label: string;
  description: string;
  icon: React.ReactNode;
}[] = [
  {
    key: 'http',
    label: 'HTTP 请求',
    description: 'REST / JSON 接口调试',
    icon: <HttpIcon size={16} />
  },
  {
    key: 'websocket',
    label: 'WebSocket',
    description: '实时双向连接',
    icon: <WebSocketIcon size={16} />
  },
  {
    key: 'sse',
    label: 'SSE',
    description: '服务端事件流（AI 流式输出）',
    icon: <SseIcon size={16} />
  },
  {
    key: 'graphql',
    label: 'GraphQL',
    description: 'Query / Variables 调试',
    icon: <GraphqlIcon size={16} />
  },
  {
    key: 'socketio',
    label: 'Socket.IO',
    description: '事件式实时通信',
    icon: <SocketIoIcon size={16} />
  },
  {
    key: 'curl',
    label: 'curl 导入',
    description: '粘贴命令自动解析',
    icon: <CurlIcon size={16} />
  }
];

const METHOD_OPTIONS: SelectOption[] = (
  ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'] as HttpMethod[]
).map((m) => ({ value: m, label: m }));

/** 新建请求对话框：顶部 tab 选类型（HTTP / WebSocket / curl），下方即对应表单 */
export function NewRequestModal({ onClose }: Props) {
  const [kind, setKind] = useState<NewKind>('http');
  const [name, setName] = useState('');
  const [method, setMethod] = useState<HttpMethod>('GET');
  const [url, setUrl] = useState('');
  const [curlText, setCurlText] = useState('');
  const [collectionId, setCollectionId] = useState<string>('');
  // curl 导入独立于其他类型：默认未分组，可选其他分组，不继承 http 等类型的选择
  const [curlCollectionId, setCurlCollectionId] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  const handleCreate = () => {
    setError(null);
    const finalName = name.trim() || '未命名请求';

    if (kind === 'curl') {
      const parsed = parseCurl(curlText);
      if ('error' in parsed) {
        setError(parsed.error);
        return;
      }
      const req = createBlankRequest('http', {
        name: finalName,
        method: parsed.method,
        url: parsed.url,
        headers: parsed.headers,
        body: parsed.body,
        collectionId: curlCollectionId || undefined
      });
      saveRequest(req);
      onClose(req.id);
      return;
    }

    if (!url.trim()) {
      setError('请输入 URL');
      return;
    }

    const req = createBlankRequest(kind as ApiItemKind, {
      name: finalName,
      method,
      url: url.trim(),
      collectionId: collectionId || undefined
    });
    saveRequest(req);
    onClose(req.id);
  };

  return (
    <Modal open title="新建请求" width={720} onClose={() => onClose()}>
      <div className="modal-form">
        <div className="kind-tabs" role="tablist" aria-label="新建类型">
          {KIND_CARDS.map((c) => (
            <button
              key={c.key}
              role="tab"
              aria-selected={kind === c.key}
              title={c.description}
              className={`kind-tab${kind === c.key ? ' active' : ''}`}
              onClick={() => {
                setKind(c.key);
                setError(null);
              }}
            >
              {c.icon}
              <span>{c.label}</span>
            </button>
          ))}
        </div>

        {kind === 'http' && (
          <>
            <div className="setting-field-row">
              <label className="setting-field">
                <span className="setting-field-label">名称</span>
                <input
                  className="text-input"
                  value={name}
                  placeholder="请求名称"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="setting-field">
                <span className="setting-field-label">所属分组</span>
                <Select
                  value={collectionId}
                  onChange={setCollectionId}
                  options={[
                    { value: '', label: '未分组' },
                    ...loadCollections().map((c) => ({ value: c.id, label: c.name }))
                  ]}
                  ariaLabel="所属分组"
                />
              </label>
              <label className="setting-field">
                <span className="setting-field-label">方法</span>
                <div className="request-method" data-method={method}>
                  <Select
                    value={method}
                    onChange={(v) => setMethod(v as HttpMethod)}
                    options={METHOD_OPTIONS}
                    optionColors={METHOD_COLOR}
                    ariaLabel="请求方法"
                  />
                </div>
              </label>
            </div>
            <label className="setting-field">
              <span className="setting-field-label">URL</span>
              <input
                className="text-input"
                value={url}
                placeholder="https://api.example.com/path"
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          </>
        )}

        {kind === 'websocket' && (
          <>
            <label className="setting-field">
              <span className="setting-field-label">WebSocket 地址</span>
              <input
                className="text-input"
                value={url}
                placeholder="wss://echo.websocket.org"
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">名称</span>
              <input
                className="text-input"
                value={name}
                placeholder="请求名称"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </>
        )}

        {kind === 'sse' && (
          <>
            <label className="setting-field">
              <span className="setting-field-label">SSE 地址</span>
              <input
                className="text-input"
                value={url}
                placeholder="https://api.example.com/events"
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">名称</span>
              <input
                className="text-input"
                value={name}
                placeholder="请求名称"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </>
        )}

        {kind === 'graphql' && (
          <>
            <label className="setting-field">
              <span className="setting-field-label">GraphQL 端点</span>
              <input
                className="text-input"
                value={url}
                placeholder="https://api.example.com/graphql"
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">名称</span>
              <input
                className="text-input"
                value={name}
                placeholder="请求名称"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </>
        )}

        {kind === 'socketio' && (
          <>
            <label className="setting-field">
              <span className="setting-field-label">Socket.IO 地址</span>
              <input
                className="text-input"
                value={url}
                placeholder="https://example.com"
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">名称</span>
              <input
                className="text-input"
                value={name}
                placeholder="请求名称"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </>
        )}

        {kind === 'curl' && (
          <>
            <label className="setting-field">
              <span className="setting-field-label">名称</span>
              <input
                className="text-input"
                value={name}
                placeholder="请求名称"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">所属分组</span>
              <Select
                value={curlCollectionId}
                onChange={setCurlCollectionId}
                options={[
                  { value: '', label: '未分组' },
                  ...loadCollections().map((c) => ({ value: c.id, label: c.name }))
                ]}
                ariaLabel="所属分组"
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">curl 命令</span>
              <textarea
                className="curl-textarea"
                value={curlText}
                placeholder={
                  'curl -X POST https://api.example.com/users \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name": "test"}\''
                }
                spellCheck={false}
                onChange={(e) => setCurlText(e.target.value)}
              />
            </label>
          </>
        )}

        {error && <div className="modal-error">{error}</div>}
      </div>

      <div className="modal-actions">
        <button className="btn-cancel" onClick={() => onClose()}>
          取消
        </button>
        <button className="btn-send" onClick={handleCreate}>
          创建
        </button>
      </div>
    </Modal>
  );
}
