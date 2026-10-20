import { useState } from 'react';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { dbNodeId } from '../../dbTree';
import { messageOf } from '@shared/utils';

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
        new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: dbNodeId(connId, database) })
      );
      onClose();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <FormModal
      title={`新建集合 · ${database}`}
      width={440}
      onClose={onClose}
      onSubmit={() => void handleCreate()}
      submitLabel="创建"
      busy={creating}
      busyLabel="创建中…"
      submitDisabled={!name.trim()}
      error={error}
      compact
    >
      <FormField label="集合名">
        <input
          className="text-input"
          value={name}
          placeholder="如 users"
          spellCheck={false}
          autoFocus
          onChange={(e) => setName(e.target.value)}
        />
      </FormField>
    </FormModal>
  );
}
