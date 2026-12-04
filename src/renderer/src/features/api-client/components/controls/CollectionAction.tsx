import { useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderIcon } from '@/components/icons';
import { CollectionModal } from '../modals/CollectionModal';

/** 侧栏头部「新建分组」按钮（挂在 renderHeaderAction 内，与「新建请求」同样带文字） */
export function CollectionAction() {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <button
        className="sidebar-action"
        title="新建分组：把请求分组管理"
        onClick={() => setCreating(true)}
      >
        <FolderIcon size={13} />
        <span className="sidebar-action-label">新建分组</span>
      </button>
      {/* 弹窗挂到 body：头部是 11px / uppercase 的文字容器，直接渲染会继承其排版 */}
      {creating &&
        createPortal(<CollectionModal onClose={() => setCreating(false)} />, document.body)}
    </>
  );
}
