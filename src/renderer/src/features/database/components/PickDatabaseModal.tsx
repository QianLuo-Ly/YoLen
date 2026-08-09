import { useEffect, useState } from 'react';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { MultiSelectListModal } from '@/components/ui/MultiSelectListModal';
import {
  getCurrentConnectionId,
  loadConnection,
  saveConnection,
  setCurrentConnectionId
} from '../store';

/** 数据库自带系统库（MySQL / PostgreSQL / MongoDB），区分展示并排在底部 */
const SYSTEM_DBS = new Set([
  // MySQL
  'information_schema',
  'mysql',
  'performance_schema',
  'sys',
  // PostgreSQL
  'postgres',
  'template0',
  'template1',
  // MongoDB
  'admin',
  'config',
  'local'
]);

interface Props {
  connId: string;
  onClose: () => void;
}

/**
 * 选库弹窗（多选）：从侧栏连接条目的「选择数据库」按钮打开，
 * 或连接成功后自动弹出。未连接时自动连接；勾选多个数据库后
 * 一起加载，侧栏展示所选库（各自展开显示表）。
 * 交互复用共享 MultiSelectListModal，本文件只提供数据加载与保存逻辑。
 */
export function PickDatabaseModal({ connId, onClose }: Props) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  // PostgreSQL 连接仅绑定单库（主进程按 databases[0] 建连，无法跨库），单选避免「多库展示错表」误导
  const single = loadConnection(connId)?.kind === 'postgres';

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const conn = loadConnection(connId);
      if (!conn) {
        if (!cancelled) {
          setError('连接配置不存在');
          setBusy(false);
        }
        return;
      }
      if (!cancelled) setSelected(conn.databases ?? []);
      try {
        // 未连接 → 自动连接
        if (getCurrentConnectionId() !== connId) {
          const res = await window.yolen.connectDb(conn);
          if (!res.ok) {
            if (!cancelled) {
              setError(res.error ?? '自动连接失败');
              setBusy(false);
            }
            return;
          }
          setCurrentConnectionId(connId);
        }
        const res = await window.yolen.listDbDatabases(connId);
        if (!cancelled) {
          if (res.ok) {
            setDbs(res.items);
          } else {
            setError(res.error ?? '获取数据库列表失败');
          }
        }
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connId]);

  const handleApply = () => {
    const conn = loadConnection(connId);
    if (!conn) return;
    // 单选模式兜底：即使回显了旧配置的多个库，保存也只保留第一个（主进程只连该库）
    saveConnection({ ...conn, databases: single ? selected.slice(0, 1) : selected });
    // 通知侧栏：重载并自动展开该连接节点（展示所选库）
    window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: connId }));
    onClose();
  };

  return (
    <MultiSelectListModal
      title={single ? '选择数据库（PostgreSQL 仅支持单库）' : '选择数据库（可多选）'}
      items={dbs}
      systemItems={SYSTEM_DBS}
      selected={selected}
      onSelectedChange={setSelected}
      loading={busy}
      error={error}
      onApply={handleApply}
      emptyText="服务器上没有数据库"
      countHint={single ? '连接仅绑定所选库' : undefined}
      maxSelected={single ? 1 : undefined}
      onClose={onClose}
    />
  );
}
