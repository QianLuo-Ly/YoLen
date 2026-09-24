import { useState } from 'react';
import { ListSelectIcon } from '@/components/icons/index';
import { PickDatabaseModal } from '../modals/PickDatabaseModal';

/** 侧栏连接条目上的「选择数据库」按钮（带自身弹窗状态） */
export function PickDbButton({ connId }: { connId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="sidebar-item-action"
        title="选择数据库"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <ListSelectIcon size={13} />
      </button>
      {open && <PickDatabaseModal connId={connId} onClose={() => setOpen(false)} />}
    </>
  );
}
