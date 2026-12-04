import { useState } from 'react';
import { FolderIcon } from '@/components/icons';
import { EmptyState } from './EmptyState';
import { Modal } from './Modal';
import { ModalActions } from './ModalActions';

/** 可选的目标分组（不含系统的「未分组」，它由组件自己渲染在最前） */
export interface MoveTarget {
  id: string;
  name: string;
}

interface Props {
  /** 被移动条目的名称（用于说明文案） */
  itemName: string;
  /** 目标分组列表 */
  targets: MoveTarget[];
  /** 当前所在分组；null = 未分组 */
  currentId: string | null;
  /** 确认：null = 移回未分组 */
  onMove: (targetId: string | null) => void;
  onCancel: () => void;
  /** 一个分组都没有时的行内提示 */
  emptyHint: string;
}

/**
 * 「移动到分组」弹窗（连接侧栏 / API 集合共用同一套交互与样式）。
 *
 * 只负责选择与确认，不接触任何 store：当前分组由调用方解析好传进来
 * （连接侧要先把指向已删分组的 id 归一成 null）。
 */
export function MoveToGroupDialog({
  itemName,
  targets,
  currentId,
  onMove,
  onCancel,
  emptyHint
}: Props) {
  const [selected, setSelected] = useState<string | null>(currentId);
  const currentLabel = currentId
    ? `「${targets.find((t) => t.id === currentId)?.name ?? '未知分组'}」`
    : '「未分组」';

  return (
    <Modal open title="移动到分组" width={420} onClose={onCancel}>
      <p className="modal-desc">
        「{itemName}」当前在{currentLabel}，选择目标分组：
      </p>
      <div className="move-list">
        <button
          className={`move-option${selected === null ? ' active' : ''}`}
          onClick={() => setSelected(null)}
        >
          <FolderIcon size={13} /> 未分组
        </button>
        {targets.map((target) => (
          <button
            className={`move-option${selected === target.id ? ' active' : ''}`}
            key={target.id}
            onClick={() => setSelected(target.id)}
          >
            <FolderIcon size={13} /> {target.name}
          </button>
        ))}
        {targets.length === 0 && <EmptyState variant="hint" title={emptyHint} />}
      </div>
      <ModalActions
        onCancel={onCancel}
        onConfirm={() => onMove(selected)}
        confirmLabel="移动"
        confirmDisabled={selected === currentId}
      />
    </Modal>
  );
}
