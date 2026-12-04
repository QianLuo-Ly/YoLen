import { MoveToGroupDialog } from '@/components/ui/MoveToGroupDialog';
import { loadCollections, loadRequest, moveToCollection } from '../../utils/store';

interface Props {
  requestId: string;
  onClose: () => void;
}

/**
 * 把请求移动到指定分组（或移回未分组）。
 * 交互壳与连接侧栏的「移动到分组」共用 components/ui/MoveToGroupDialog。
 */
export function MoveToCollectionModal({ requestId, onClose }: Props) {
  const request = loadRequest(requestId);

  return (
    <MoveToGroupDialog
      itemName={request?.name ?? '该请求'}
      targets={loadCollections()}
      currentId={request?.collectionId ?? null}
      onMove={(collectionId) => {
        if (request) moveToCollection(requestId, collectionId);
        onClose();
      }}
      onCancel={onClose}
      emptyHint="还没有分组，可在侧栏工具区「新建分组」"
    />
  );
}
