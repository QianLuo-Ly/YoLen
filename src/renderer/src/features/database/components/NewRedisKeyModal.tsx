import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';

interface Props {
  connId: string;
  /** Redis db 编号（如 '0'） */
  database: string;
  onClose: () => void;
}

/** 各类型初始值输入提示 */
const VALUE_HINTS: Record<string, string> = {
  string: '字符串值（单行）',
  hash: '每行一条：field=value',
  list: '每行一条：列表元素（RPUSH）',
  set: '每行一条：集合成员（SADD）',
  zset: '每行一条：score 空格 member，如 1 apple'
};

const KEY_TYPES = [
  { value: 'string', label: 'String' },
  { value: 'hash', label: 'Hash' },
  { value: 'list', label: 'List' },
  { value: 'set', label: 'Set' },
  { value: 'zset', label: 'ZSet（有序集合）' }
];

/** 解析初始值输入 → 命令参数数组（按类型） */
function buildArgs(type: string, keyName: string, text: string): string[] {
  const q = (s: string) => JSON.stringify(s);
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  switch (type) {
    case 'string':
      return ['SET', q(keyName), q(lines[0] ?? '')];
    case 'hash':
      return [
        'HSET',
        q(keyName),
        ...lines.flatMap((l) =>
          l
            .split('=', 2)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ];
    case 'list':
      return ['RPUSH', q(keyName), ...lines.map(q)];
    case 'set':
      return ['SADD', q(keyName), ...lines.map(q)];
    case 'zset': {
      const args: string[] = ['ZADD', q(keyName)];
      for (const line of lines) {
        const idx = line.indexOf(' ');
        const score = idx >= 0 ? line.slice(0, idx).trim() : line;
        const member = idx >= 0 ? line.slice(idx + 1).trim() : '';
        if (!member) continue;
        args.push(score, q(member));
      }
      return args;
    }
    default:
      return [];
  }
}

/** 新建 Redis Key 弹窗：选择类型 + 输入初始值，执行对应命令后刷新 db 节点 */
export function NewRedisKeyModal({ connId, database, onClose }: Props) {
  const [keyName, setName] = useState('');
  const [type, setType] = useState('string');
  const [valueText, setValueText] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async () => {
    const trimmed = keyName.trim();
    if (!trimmed) {
      setError('请输入 Key 名称');
      return;
    }
    const args = buildArgs(type, trimmed, valueText);
    if (args.length === 0) {
      setError('请输入初始值');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await window.yolen.queryDb(connId, args.join(' '));
      if (!res.ok) {
        setError(res.error ?? '创建失败');
        return;
      }
      // 刷新 db 节点，树中展示新 Key
      window.dispatchEvent(
        new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: `db|${connId}|${database}` })
      );
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal open title={`新建 Key · db${database}`} width={480} onClose={onClose}>
      <div className="modal-form">
        <div className="setting-fields">
          <label className="setting-field">
            <span className="setting-field-label">Key 名称</span>
            <input
              className="text-input"
              value={keyName}
              placeholder="如 user:1001"
              spellCheck={false}
              autoFocus
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">类型</span>
            <Select value={type} ariaLabel="Key 类型" options={KEY_TYPES} onChange={setType} />
          </label>
        </div>
        <label className="setting-field">
          <span className="setting-field-label">初始值</span>
          <textarea
            className="text-input redis-value-area"
            value={valueText}
            placeholder={VALUE_HINTS[type]}
            spellCheck={false}
            onChange={(e) => setValueText(e.target.value)}
          />
        </label>
        {error && <div className="modal-error">{error}</div>}
      </div>
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          取消
        </button>
        <button
          className="btn-send"
          disabled={creating || !keyName.trim()}
          onClick={() => void handleCreate()}
        >
          {creating ? '创建中…' : '创建'}
        </button>
      </div>
    </Modal>
  );
}
