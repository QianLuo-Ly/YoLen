import { useState } from 'react';
import { ListSelectIcon } from '@/components/icons/index';
import { PickSchemaModal } from '../modals/PickSchemaModal';

/** 侧栏数据库节点（PG/mssql）上的「选择 schema」按钮（带自身弹窗状态） */
export function PickSchemaButton({ connId, database }: { connId: string; database: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="sidebar-item-action"
        title="选择 schema"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <ListSelectIcon size={13} />
      </button>
      {open && (
        <PickSchemaModal connId={connId} database={database} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
