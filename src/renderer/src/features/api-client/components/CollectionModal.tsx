import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { createCollectionId, deleteCollection, loadCollections, saveCollection } from '../store';

interface Props {
  /** 编辑的分组 id；undefined 表示新建 */
  collectionId?: string;
  /** 删除确认模式 */
  deleteMode?: boolean;
  onClose: () => void;
}

/**
 * 分组新建 / 重命名 / 删除弹窗。
 * 删除分组时其下请求移回「未分组」，请求本身不丢失。
 */
export function CollectionModal({ collectionId, deleteMode, onClose }: Props) {
  const existing = collectionId ? loadCollections().find((c) => c.id === collectionId) : undefined;
  const [name, setName] = useState(existing?.name ?? '');
  const [error, setError] = useState<string | null>(null);

  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入分组名称');
      return;
    }
    saveCollection({ id: collectionId ?? createCollectionId(), name: trimmed });
    onClose();
  };

  const handleDelete = () => {
    if (collectionId) deleteCollection(collectionId);
    onClose();
  };

  if (deleteMode) {
    return (
      <Modal open title="删除分组" width={420} onClose={onClose}>
        <p className="modal-desc">
          删除分组「{existing?.name ?? ''}」？其下请求将移回「未分组」，请求本身不会丢失。
        </p>
        <div className="modal-actions">
          <button className="btn-cancel" onClick={onClose}>
            取消
          </button>
          <button className="btn-danger-text" onClick={handleDelete}>
            删除
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open title={collectionId ? '重命名分组' : '新建分组'} width={300} onClose={onClose}>
      <div className="modal-form modal-form--compact">
        <label className="setting-field">
          <span className="setting-field-label">分组名称</span>
          <input
            className="text-input"
            value={name}
            placeholder="如：用户服务 / 支付接口"
            autoFocus
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSave();
            }}
          />
        </label>
        {error && <div className="modal-error">{error}</div>}
      </div>
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          取消
        </button>
        <button className="btn-send" onClick={handleSave}>
          保存
        </button>
      </div>
    </Modal>
  );
}
