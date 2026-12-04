import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { MoveToGroupDialog } from '@/components/ui/MoveToGroupDialog';
import { FolderIcon } from '@/components/icons';
import type { ModuleItem } from '@shared/types';
import type { GroupController } from '@/utils/connectionGroups';

/**
 * 连接侧栏分组 UI（db / mq / ssh 三模块共用）：
 * 头部「新建分组」按钮、分组节点弹窗（新建 / 重命名 / 删除）、连接「移动到分组」弹窗。
 * 与 API 调试的分组一致，但不提供历史 / 环境变量入口。
 */

/** 侧栏头部「新建分组」按钮（挂在 renderHeaderAction 内，与「新建连接」同样带文字） */
export function SidebarGroupAction({ groups }: { groups: GroupController }) {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <button
        className="sidebar-action"
        title="新建分组：把连接分组管理"
        onClick={() => setCreating(true)}
      >
        <FolderIcon size={13} />
        <span className="sidebar-action-label">新建分组</span>
      </button>
      {/* 弹窗挂到 body：头部是 11px / uppercase 的文字容器，直接渲染会继承其排版 */}
      {creating &&
        createPortal(
          <GroupFormModal groups={groups} onClose={() => setCreating(false)} />,
          document.body
        )}
    </>
  );
}

/**
 * 分组相关右键弹窗统一入口：dialogKey 为 group-rename / group-delete / move-group。
 * item 是分组节点（重命名/删除）或连接节点（移动到分组）。
 */
export function ConnectionGroupDialog({
  groups,
  item,
  dialogKey,
  onClose
}: {
  groups: GroupController;
  item: ModuleItem;
  dialogKey: string;
  onClose: () => void;
}) {
  if (dialogKey === 'move-group') {
    return (
      <MoveToGroupModal groups={groups} connName={item.name} connId={item.id} onClose={onClose} />
    );
  }
  return (
    <GroupFormModal
      groups={groups}
      groupId={item.id}
      deleteMode={dialogKey === 'group-delete'}
      onClose={onClose}
    />
  );
}

/** 新建 / 重命名分组；deleteMode 时为删除确认（组内连接移回未分组） */
function GroupFormModal({
  groups,
  groupId,
  deleteMode,
  onClose
}: {
  groups: GroupController;
  groupId?: string;
  deleteMode?: boolean;
  onClose: () => void;
}) {
  const existing = groupId ? groups.loadById(groupId) : undefined;
  const [name, setName] = useState(existing?.name ?? '');
  const [error, setError] = useState<string | null>(null);

  if (deleteMode) {
    const count = groupId ? groups.connectionsOf(groupId).length : 0;
    return (
      <ConfirmActionModal
        title="删除分组"
        message={`删除分组「${existing?.name ?? ''}」？${
          count > 0 ? `其中 ${count} 个连接将移回「未分组」，` : ''
        }连接本身不会丢失。`}
        confirmLabel="删除"
        onConfirm={() => {
          if (groupId) groups.remove(groupId);
          onClose();
        }}
        onClose={onClose}
      />
    );
  }

  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入分组名称');
      return;
    }
    groups.save({ id: groupId ?? groups.createId(), name: trimmed });
    onClose();
  };

  return (
    <FormModal
      title={groupId ? '重命名分组' : '新建分组'}
      width={300}
      onClose={onClose}
      onSubmit={handleSave}
      submitLabel="保存"
      error={error}
      compact
    >
      <FormField label="分组名称">
        <input
          className="text-input"
          value={name}
          placeholder="如：生产环境 / 测试环境"
          autoFocus
          spellCheck={false}
          onChange={(e) => setName(e.target.value)}
        />
      </FormField>
    </FormModal>
  );
}

/** 把连接移动到指定分组（或移回未分组）：交互壳与 API 集合的「移动到分组」共用 */
function MoveToGroupModal({
  groups,
  connId,
  connName,
  onClose
}: {
  groups: GroupController;
  connId: string;
  connName: string;
  onClose: () => void;
}) {
  return (
    <MoveToGroupDialog
      itemName={connName}
      targets={groups.loadAll()}
      currentId={groups.groupIdOf(connId)}
      onMove={(groupId) => {
        groups.move(connId, groupId);
        onClose();
      }}
      onCancel={onClose}
      emptyHint="还没有分组，可在侧栏头部「新建分组」新建"
    />
  );
}
