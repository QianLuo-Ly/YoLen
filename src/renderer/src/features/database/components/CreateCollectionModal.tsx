import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';

interface Props {
  connId: string;
  /** 所属数据库名（MongoDB） */
  database: string;
  onClose: () => void;
}

/** 新建 MongoDB 集合弹窗：创建后刷新库节点（树中展示新集合） */
export function CreateCollectionModal({ connId, database, onClose }: Props) {
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入集合名');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await window.yolen.mongoWrite(
        connId,
        'createCollection',
        database,
        trimmed,
        null
      );
      if (!res.ok) {
        setError(res.error ?? '创建失败');
        return;
      }
      // 重载库节点，树中展示新集合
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
    <Modal open title={`新建集合 · ${database}`} width={440} onClose={onClose}>
      <div className="modal-form">
        <label className="setting-field">
          <span className="setting-field-label">集合名</span>
          <input
            className="text-input"
            value={name}
            placeholder="如 users"
            spellCheck={false}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreate();
            }}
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
          disabled={creating || !name.trim()}
          onClick={() => void handleCreate()}
        >
          {creating ? '创建中…' : '创建'}
        </button>
      </div>
    </Modal>
  );
}
