import { useEffect, useState } from 'react';
import { SIDEBAR_RELOAD_EVENT } from '@/features/types';
import { MultiSelectListModal } from '@/components/ui/MultiSelectListModal';
import { PG_SYSTEM_SCHEMAS } from '@shared/types';
import { dbNodeId } from '../../dbTree';
import { isDbConnectedLocal, ensureConnected, loadConnection, saveConnection } from '../../store';
import { messageOf } from '@shared/utils';

/** PostgreSQL 系统 schema（与主进程过滤共用 shared 常量，单一来源） */
const SYSTEM_SCHEMAS = new Set<string>(PG_SYSTEM_SCHEMAS);
/** SQL Server 内置管理 schema（主进程 DB_LIST_SCHEMAS 已过滤，此处仅 UI 置底展示） */
const MSSQL_SYSTEM_SCHEMAS = new Set(['INFORMATION_SCHEMA', 'sys', 'guest']);

interface Props {
  connId: string;
  database: string;
  onClose: () => void;
}

/**
 * 选 schema 弹窗（多选）：从侧栏数据库节点（PG/mssql）的「选择 schema」按钮打开。
 * 勾选后保存到连接配置的 schemas[database]，侧栏该库只展示选中的 schema。
 * 未配置（空选择）时显示该库全部 schema。
 * 交互复用共享 MultiSelectListModal，本文件只提供数据加载与保存逻辑。
 */
export function PickSchemaModal({ connId, database, onClose }: Props) {
  const [schemas, setSchemas] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const connKind = loadConnection(connId)?.kind;
  // 系统 schema 按类型区分（PG 用 pg_*，SQL Server 用 INFORMATION_SCHEMA/sys/guest）
  const systemSchemas = connKind === 'mssql' ? MSSQL_SYSTEM_SCHEMAS : SYSTEM_SCHEMAS;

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
      // 已配置 → 回显选中项；未配置 → 默认全选
      const saved = conn.schemas?.[database];
      try {
        // 未连接 → 自动连接（ensureConnected 统一处理已连/未连与 markConnected）
        if (!isDbConnectedLocal(connId)) {
          const res = await ensureConnected(connId);
          if (!res.ok) {
            if (!cancelled) {
              setError(res.error ?? '自动连接失败');
              setBusy(false);
            }
            return;
          }
        }
        // schema 列表：专用通道（可列出无表的空 schema），仅 PG/mssql 有值
        const res = await window.yolen.listDbSchemas(connId, database);
        if (!cancelled) {
          if (res.ok) {
            setSchemas(res.items);
            setSelected(saved ?? res.items);
          } else {
            setError(res.error ?? '获取 schema 列表失败');
          }
        }
      } catch (e) {
        if (!cancelled) setError(messageOf(e));
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connId, database]);

  const handleApply = () => {
    const conn = loadConnection(connId);
    if (!conn) return;
    saveConnection({ ...conn, schemas: { ...(conn.schemas ?? {}), [database]: selected } });
    // 通知侧栏：重载该库节点（按选中 schema 展示）
    window.dispatchEvent(
      new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: dbNodeId(connId, database) })
    );
    onClose();
  };

  return (
    <MultiSelectListModal
      title={`选择 schema · ${database}`}
      items={schemas}
      systemItems={systemSchemas}
      selected={selected}
      onSelectedChange={setSelected}
      loading={busy}
      error={error}
      onApply={handleApply}
      applyLabel="应用"
      allowEmpty
      emptyText="该库下没有 schema"
      countHint="不选 = 显示全部"
      onClose={onClose}
    />
  );
}
