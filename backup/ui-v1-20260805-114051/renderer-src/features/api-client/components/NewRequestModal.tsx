import { useState } from 'react';
import type { HttpMethod } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { Select, type SelectOption } from '@/components/ui/Select';
import { HttpIcon, WebSocketIcon, CurlIcon } from '@/components/icons';
import { createBlankRequest, saveRequest } from '../store';
import { parseCurl } from '../curl';

interface Props {
  onClose: (id?: string) => void;
}

type NewKind = 'http' | 'websocket' | 'curl';

const KIND_CARDS: { key: NewKind; label: string; description: string; icon: React.ReactNode }[] = [
  { key: 'http', label: 'HTTP 请求', description: 'REST / JSON 接口调试', icon: <HttpIcon size={18} /> },
  { key: 'websocket', label: 'WebSocket', description: '实时双向连接', icon: <WebSocketIcon size={18} /> },
  { key: 'curl', label: 'curl 导入', description: '粘贴命令自动解析', icon: <CurlIcon size={18} /> }
];

const METHOD_OPTIONS: SelectOption[] = (
  ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'] as HttpMethod[]
).map((m) => ({ value: m, label: m }));

/** 新建请求对话框：HTTP / WebSocket / curl 导入 */
export function NewRequestModal({ onClose }: Props) {
  const [kind, setKind] = useState<NewKind>('http');
  const [name, setName] = useState('');
  const [method, setMethod] = useState<HttpMethod>('GET');
  const [url, setUrl] = useState('');
  const [curlText, setCurlText] = useState('');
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
        body: parsed.body
      });
      saveRequest(req);
      onClose(req.id);
      return;
    }

    if (!url.trim()) {
      setError('请输入 URL');
      return;
    }

    const req = createBlankRequest(kind === 'websocket' ? 'websocket' : 'http', {
      name: finalName,
      method,
      url: url.trim()
    });
    saveRequest(req);
    onClose(req.id);
  };

  return (
    <Modal open title="新建" width={560} onClose={() => onClose()}>
      <div className="kind-cards" role="radiogroup" aria-label="新建类型">
        {KIND_CARDS.map((c) => (
          <button
            key={c.key}
            role="radio"
            aria-checked={kind === c.key}
            className={`kind-card${kind === c.key ? ' active' : ''}`}
            onClick={() => {
              setKind(c.key);
              setError(null);
            }}
          >
            <span className="kind-card-icon">{c.icon}</span>
            <span className="kind-card-text">
              <span className="kind-card-label">{c.label}</span>
              <span className="kind-card-desc">{c.description}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="modal-form">
        <label className="setting-field">
          <span className="setting-field-label">名称</span>
          <input
            className="text-input"
            value={name}
            placeholder="请求名称"
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        {kind === 'http' && (
          <>
            <label className="setting-field">
              <span className="setting-field-label">方法</span>
              <Select value={method} onChange={(v) => setMethod(v as HttpMethod)} options={METHOD_OPTIONS} ariaLabel="请求方法" />
            </label>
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
        )}

        {kind === 'curl' && (
          <label className="setting-field">
            <span className="setting-field-label">curl 命令</span>
            <textarea
              className="curl-textarea"
              value={curlText}
              placeholder={'curl -X POST https://api.example.com/users \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name": "test"}\''}
              spellCheck={false}
              onChange={(e) => setCurlText(e.target.value)}
            />
          </label>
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
