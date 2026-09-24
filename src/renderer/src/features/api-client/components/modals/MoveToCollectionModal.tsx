import { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { EmptyState } from '@/components/ui/EmptyState';
import { ModalActions } from '@/components/ui/ModalActions';
import { FolderIcon } from '@/components/icons';
import { loadCollections, loadRequest, moveToCollection, UNGROUPED_ID } from '../../utils/store';

interface Props {
  requestId: string;
  onClose: () => void;
}

/**
 * 把请求移动到指定分组（或移回未分组）。
 */
export function MoveToCollectionModal({ requestId, onClose }: Props) {
  const request = loadRequest(requestId);
  const collections = loadCollections();
  const currentId = request?.collectionId ?? UNGROUPED_ID;
  const [selected, setSelected] = useState<string>(currentId);

  const handleMove = () => {
    if (request) {
      moveToCollection(requestId, selected === UNGROUPED_ID ? null : selected);
    }
    onClose();
  };

  return (
    <Modal open title="移动到分组" width={420} onClose={onClose}>
      <p className="modal-desc">
        「{request?.name ?? '该请求'}」当前在
        {request?.collectionId
          ? `「${collections.find((c) => c.id === request.collectionId)?.name ?? '未知分组'}」`
          : '「未分组」'}
        ，选择目标分组：
      </p>
      <div className="move-list">
        <button
          className={`move-option${selected === UNGROUPED_ID ? ' active' : ''}`}
          onClick={() => setSelected(UNGROUPED_ID)}
        >
          <FolderIcon size={13} /> 未分组
        </button>
        {collections.map((col) => (
          <button
            className={`move-option${selected === col.id ? ' active' : ''}`}
            key={col.id}
            onClick={() => setSelected(col.id)}
          >
            <FolderIcon size={13} /> {col.name}
          </button>
        ))}
        {collections.length === 0 && (
          <EmptyState variant="hint" title="还没有分组，可在侧栏工具区「新建分组」" />
        )}
      </div>
      <ModalActions
        onCancel={onClose}
        onConfirm={handleMove}
        confirmLabel="移动"
        confirmDisabled={selected === currentId}
      />
    </Modal>
  );
}
