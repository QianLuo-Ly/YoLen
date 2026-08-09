import { useState } from 'react';
import { FormModal } from '@/components/ui/FormModal';
import { FormField, FormFieldRow } from '@/components/ui/FormField';
import { Select } from '@/components/ui/Select';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { dbNodeId } from '../dbTree';
import { redisArg } from '../redis';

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
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  switch (type) {
    case 'string':
      return ['SET', redisArg(keyName), redisArg(lines[0] ?? '')];
    case 'hash':
      return [
        'HSET',
        redisArg(keyName),
        ...lines.flatMap((l) => {
          // field=value 形式：值内含 = 时保留后半段（split 只切第一处）
          const idx = l.indexOf('=');
          if (idx < 0) return [l.trim()].filter(Boolean);
          const field = l.slice(0, idx).trim();
          const value = l.slice(idx + 1).trim();
          return [field, value].filter(Boolean);
        })
      ];
    case 'list':
      return ['RPUSH', redisArg(keyName), ...lines.map(redisArg)];
    case 'set':
      return ['SADD', redisArg(keyName), ...lines.map(redisArg)];
    case 'zset': {
      const args: string[] = ['ZADD', redisArg(keyName)];
      for (const line of lines) {
        const idx = line.indexOf(' ');
        const score = idx >= 0 ? line.slice(0, idx).trim() : line;
        const member = idx >= 0 ? line.slice(idx + 1).trim() : '';
        if (!member) continue;
        args.push(score, redisArg(member));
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
  const [ttl, setTtl] = useState(''); // 秒；留空 = 永不过期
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
      // context = db 编号：不传则恒在 db0 创建，与弹窗标题/树节点不一致
      const res = await window.yolen.queryDb(connId, args.join(' '), database);
      if (!res.ok) {
        setError(res.error ?? '创建失败');
        return;
      }
      // 过期时间（秒）：填了正整数才设置；留空 = 永不过期
      const ttlNum = Number(ttl);
      if (ttl.trim() !== '' && Number.isFinite(ttlNum) && ttlNum > 0) {
        const expireRes = await window.yolen.queryDb(
          connId,
          `EXPIRE ${redisArg(trimmed)} ${Math.floor(ttlNum)}`,
          database
        );
        if (!expireRes.ok) {
          setError(expireRes.error ?? '设置过期时间失败');
          return;
        }
      }
      // 刷新 db 节点，树中展示新 Key
      window.dispatchEvent(
        new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: dbNodeId(connId, database) })
      );
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <FormModal
      title={`新建 Key · db${database}`}
      width={480}
      onClose={onClose}
      onSubmit={() => void handleCreate()}
      submitLabel="创建"
      busy={creating}
      busyLabel="创建中…"
      submitDisabled={!keyName.trim()}
      error={error}
    >
      <FormFieldRow>
        <FormField label="Key 名称">
          <input
            className="text-input"
            value={keyName}
            placeholder="如 user:1001"
            spellCheck={false}
            autoFocus
            onChange={(e) => setName(e.target.value)}
          />
        </FormField>
        <FormField label="过期时间（秒）">
          <input
            className="text-input"
            type="number"
            min={1}
            value={ttl}
            placeholder="留空永不过期"
            onChange={(e) => setTtl(e.target.value)}
          />
        </FormField>
      </FormFieldRow>
      <FormField label="类型">
        <Select value={type} ariaLabel="Key 类型" options={KEY_TYPES} onChange={setType} />
      </FormField>
      <FormField label="初始值">
        <textarea
          className="text-input redis-value-area"
          value={valueText}
          placeholder={VALUE_HINTS[type]}
          spellCheck={false}
          onChange={(e) => setValueText(e.target.value)}
        />
      </FormField>
    </FormModal>
  );
}
