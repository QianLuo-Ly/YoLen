import type { ReactNode } from 'react';
import { SIDEBAR_RELOAD_EVENT, decodeIdPart, parseTableTab } from '../../types';
import type { ModuleItem } from '@shared/types';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { CreateCollectionModal } from './modals/CreateCollectionModal';
import { CreateDatabaseModal } from './modals/CreateDatabaseModal';
import { CreateTableModal } from './modals/CreateTableModal';
import { NewConnectionModal } from './modals/NewConnectionModal';
import { NewRedisKeyModal } from './modals/NewRedisKeyModal';
import { TableDdlModal } from './modals/TableDdlModal';
import { escapeSql, tableRef, quoteIdent } from './sql/sql';
import { dbNodeId } from '../dbTree';
import { redisArg } from '../utils/redis';
import { loadConnection } from '../store';
import { dbKindCapabilities } from '@shared/types';

/**
 * 右键菜单 dialog 弹窗渲染：新建数据库 / 新建集合 / 新建 Key / 删除集合 / 删除索引 / 删除库 / 编辑连接。
 * 从 database/index.tsx 拆出，保持模块注册文件聚焦于注册本身。
 */

/** 弹窗组件包装（懒加载入口）：database/index.tsx 经 React.lazy 按需加载本文件 */
export function DbContextDialog(props: {
  item: ModuleItem;
  onClose: () => void;
  dialogKey?: string;
}) {
  return <>{renderDbContextDialog(props.item, props.onClose, props.dialogKey)}</>;
}

/** 策略模式：dialogKey → 渲染函数映射（替代巨型 switch，易维护、易测试） */
type DialogContext = {
  conn: ReturnType<typeof loadConnection>;
  dbName: string;
  /** schema 节点右键时所属 schema（PG/MSSQL；其余为空） */
  schema: string;
  table: string;
  item: ModuleItem;
  onClose: () => void;
  reloadNode: (nodeId: string) => void;
};

type DialogRenderer = (ctx: DialogContext) => ReactNode | null;

const DIALOG_MAP: Record<string, DialogRenderer> = {
  'create-db': ({ item, onClose }) =>
    loadConnection(item.id) ? <CreateDatabaseModal connId={item.id} onClose={onClose} /> : null,

  'create-table': ({ conn, dbName, schema, onClose }) =>
    conn ? (
      <CreateTableModal connId={conn.id} database={dbName} schema={schema} onClose={onClose} />
    ) : null,

  'create-collection': ({ conn, dbName, onClose }) =>
    conn && dbName ? (
      <CreateCollectionModal connId={conn.id} database={dbName} onClose={onClose} />
    ) : null,

  'create-key': ({ conn, dbName, onClose }) =>
    conn ? <NewRedisKeyModal connId={conn.id} database={dbName} onClose={onClose} /> : null,

  'delete-collection': ({ conn, dbName, table, onClose, reloadNode }) =>
    conn && dbName && table ? (
      <ConfirmActionModal
        title="删除集合"
        message={
          <>
            确定删除集合 <code>{table}</code> 吗？集合内全部文档将一并删除且不可恢复。
          </>
        }
        onConfirm={async () => {
          const res = await window.yolen.mongoWrite(conn.id, 'dropCollection', dbName, table, null);
          if (!res.ok) throw new Error(res.error ?? '删除集合失败');
          reloadNode(dbNodeId(conn.id, dbName));
          onClose();
        }}
        onClose={onClose}
      />
    ) : null,

  'delete-index': ({ conn, dbName, onClose, reloadNode }) =>
    conn && dbName ? (
      <ConfirmActionModal
        title="删除索引"
        message={
          <>
            确定删除索引 <code>{dbName}</code> 吗？索引及其全部文档将一并删除且不可恢复。
          </>
        }
        onConfirm={async () => {
          const res = await window.yolen.esWrite(conn.id, 'deleteIndex', dbName, null);
          if (!res.ok) throw new Error(res.error ?? '删除索引失败');
          reloadNode(conn.id);
          onClose();
        }}
        onClose={onClose}
      />
    ) : null,

  'delete-db': ({ conn, dbName, onClose, reloadNode }) =>
    conn && dbName ? (
      <ConfirmActionModal
        title={`删除${dbKindCapabilities(conn.kind).dbNodeName}`}
        message={
          <>
            确定删除{dbKindCapabilities(conn.kind).dbNodeName} <code>{dbName}</code>{' '}
            吗？该操作不可恢复。
          </>
        }
        onConfirm={async () => {
          if (conn.kind === 'mongodb') {
            const res = await window.yolen.mongoWrite(conn.id, 'dropDatabase', dbName, '', null);
            if (!res.ok) throw new Error(res.error ?? '删除数据库失败');
          } else if (conn.kind === 'dm') {
            // 达梦：库层节点是模式，对应 DROP SCHEMA（DROP DATABASE 是实例级操作，普通连接无权也不该做）
            const res = await window.yolen.queryDb(
              conn.id,
              `DROP SCHEMA ${quoteIdent('dm', dbName)}`
            );
            if (!res.ok) throw new Error(res.error ?? '删除模式失败');
          } else {
            const ident = quoteIdent(conn.kind, dbName);
            // PostgreSQL：先释放该库的辅助连接（多选库后只要展开过就会占着它，
            // 不释放则 DROP DATABASE 报「database is being accessed by other users」）
            if (conn.kind === 'postgres') {
              await window.yolen.releaseDbDatabase(conn.id, dbName);
            }
            const res = await window.yolen.queryDb(conn.id, `DROP DATABASE ${ident}`);
            if (!res.ok) throw new Error(res.error ?? '删除数据库失败');
          }
          reloadNode(conn.id);
          onClose();
        }}
        onClose={onClose}
      />
    ) : null,

  ddl: ({ item, onClose }) => {
    const parsed = parseTableTab(item.id);
    return parsed ? (
      <TableDdlModal
        connectionId={parsed.connId}
        database={parsed.database}
        table={parsed.table}
        schema={parsed.schema}
        onClose={onClose}
      />
    ) : null;
  },

  'truncate-table': renderTableMutationDialog(true),
  'drop-table': renderTableMutationDialog(false),

  'delete-key': ({ conn, dbName, table, onClose, reloadNode }) =>
    conn && table ? (
      <ConfirmActionModal
        title="删除 Key"
        message={
          <>
            确定删除 Redis Key <code>{table}</code> 吗？
          </>
        }
        onConfirm={async () => {
          const res = await window.yolen.queryDb(conn.id, `DEL ${redisArg(table)}`, dbName);
          if (!res.ok) throw new Error(res.error ?? '删除失败');
          reloadNode(dbNodeId(conn.id, dbName));
          onClose();
        }}
        onClose={onClose}
      />
    ) : null
};

/** 表清空/删除对话框渲染器（PG/MSSQL/ClickHouse 需先判定对象类型） */
function renderTableMutationDialog(isTruncate: boolean): DialogRenderer {
  return ({ conn, item, onClose, reloadNode }) => {
    const parsed = parseTableTab(item.id);
    if (!conn || !parsed) return null;
    const target = tableRef(conn.kind, parsed.database, parsed.table, parsed.schema);
    return (
      <ConfirmActionModal
        title={isTruncate ? '清空表' : '删除表'}
        message={
          <>
            确定{isTruncate ? '清空' : '删除'}表 <code>{parsed.table}</code> 吗？
            {isTruncate ? '将删除全部数据（保留表结构）。' : '表结构与数据将一并删除且不可恢复。'}
          </>
        }
        confirmLabel={isTruncate ? '确认清空' : '确认删除'}
        onConfirm={async () => {
          // PostgreSQL：先判定对象类型（表/视图/物化视图）
          if (conn.kind === 'postgres') {
            // 目标库随查询下传：主连接可能不在该库（多选库场景），由主进程路由到该库的辅助连接
            const dbOptions = { database: parsed.database };
            const reg = `${quoteIdent('postgres', parsed.schema || 'public')}.${quoteIdent('postgres', parsed.table)}`;
            const typeRes = await window.yolen.queryDb(
              conn.id,
              'SELECT c.relkind AS kind FROM pg_class c WHERE c.oid = $1::regclass',
              reg,
              dbOptions
            );
            if (typeRes.ok && typeRes.rows.length > 0) {
              const objKind = String(typeRes.rows[0]?.kind ?? '');
              if (isTruncate && (objKind === 'v' || objKind === 'm')) {
                throw new Error('视图/物化视图不支持清空（TRUNCATE），请对基表操作或删除视图');
              }
              if (!isTruncate && (objKind === 'v' || objKind === 'm')) {
                const verb = objKind === 'm' ? 'DROP MATERIALIZED VIEW' : 'DROP VIEW';
                const res = await window.yolen.queryDb(
                  conn.id,
                  `${verb} ${target}`,
                  undefined,
                  dbOptions
                );
                if (!res.ok) throw new Error(res.error ?? '删除失败');
                reloadNode(dbNodeId(conn.id, parsed.database));
                onClose();
                return;
              }
            }
          }
          // SQL Server：视图用 DROP VIEW、清空视图直接拒绝
          if (conn.kind === 'mssql') {
            const dbRef = quoteIdent('mssql', parsed.database);
            const schemaLit = `'${escapeSql('mssql', parsed.schema || 'dbo')}'`;
            const tableLit = `'${escapeSql('mssql', parsed.table)}'`;
            const typeRes = await window.yolen.queryDb(
              conn.id,
              `SELECT o.type AS kind FROM ${dbRef}.sys.objects o
               WHERE o.schema_id = SCHEMA_ID(${schemaLit}) AND o.name = ${tableLit}`
            );
            if (typeRes.ok && typeRes.rows.length > 0) {
              const objKind = String(typeRes.rows[0]?.kind ?? '');
              if (isTruncate && objKind === 'V') {
                throw new Error('视图不支持清空（TRUNCATE），请对基表操作或删除视图');
              }
              if (!isTruncate && objKind === 'V') {
                const res = await window.yolen.queryDb(conn.id, `DROP VIEW ${target}`);
                if (!res.ok) throw new Error(res.error ?? '删除失败');
                reloadNode(dbNodeId(conn.id, parsed.database));
                onClose();
                return;
              }
            }
          }
          // ClickHouse：system.tables 的 engine 区分表/视图
          if (conn.kind === 'clickhouse') {
            const dbLit = `'${escapeSql('clickhouse', parsed.database)}'`;
            const tableLit = `'${escapeSql('clickhouse', parsed.table)}'`;
            const typeRes = await window.yolen.queryDb(
              conn.id,
              `SELECT engine AS kind FROM system.tables WHERE database = ${dbLit} AND name = ${tableLit}`
            );
            if (typeRes.ok && typeRes.rows.length > 0) {
              const engine = String(typeRes.rows[0]?.kind ?? '');
              const isView = engine === 'View' || engine === 'MaterializedView';
              if (isTruncate && isView) {
                throw new Error('视图/物化视图不支持清空（TRUNCATE），请对基表操作或删除视图');
              }
              if (!isTruncate && isView) {
                const res = await window.yolen.queryDb(conn.id, `DROP VIEW ${target}`);
                if (!res.ok) throw new Error(res.error ?? '删除失败');
                reloadNode(dbNodeId(conn.id, parsed.database));
                onClose();
                return;
              }
            }
          }
          // SQLite 不支持 TRUNCATE TABLE，用 DELETE FROM 代替
          if (conn.kind === 'sqlite' && isTruncate) {
            const res = await window.yolen.queryDb(
              conn.id,
              `DELETE FROM ${tableRef(conn.kind, parsed.database, parsed.table, parsed.schema)}`
            );
            if (!res.ok) throw new Error(res.error ?? '清空失败');
            reloadNode(dbNodeId(conn.id, parsed.database));
            onClose();
            return;
          }
          const res = await window.yolen.queryDb(
            conn.id,
            `${isTruncate ? 'TRUNCATE TABLE' : 'DROP TABLE'} ${target}`,
            undefined,
            // PostgreSQL 多选库：语句要落在节点所属库（其余类型忽略该选项）
            parsed.database ? { database: parsed.database } : undefined
          );
          if (!res.ok) throw new Error(res.error ?? (isTruncate ? '清空失败' : '删除失败'));
          reloadNode(dbNodeId(conn.id, parsed.database));
          onClose();
        }}
        onClose={onClose}
      />
    );
  };
}

export function renderDbContextDialog(
  item: ModuleItem,
  onClose: () => void,
  dialogKey?: string
): ReactNode {
  // 解析节点所属连接（连接节点自身或 db/table 节点的 connId 段）
  const connId = loadConnection(item.id) ? item.id : (item.id.split('|')[1] ?? null);
  const conn = connId ? loadConnection(connId) : undefined;
  // 名称段在节点 id 中经 encodeIdPart 编码（兼容名称含 |），此处还原
  // schema 节点 id 为 schema|connId|database|schema（第四段为 schema 名）
  const [, , dbOrIndex, schemaOrTable, tableName] = item.id.split('|');
  const dbName = decodeIdPart(dbOrIndex ?? '');
  // schema 节点：第三段是 database、第四段是 schema；其余节点第三段是 table
  const schema = item.id.startsWith('schema|') ? decodeIdPart(schemaOrTable ?? '') : '';
  const table = decodeIdPart(tableName ?? '');
  const reloadNode = (nodeId: string) => {
    window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: nodeId }));
  };

  // 策略查找：匹配则调用渲染器，否则回退到默认「编辑连接」
  const renderer = dialogKey ? DIALOG_MAP[dialogKey] : undefined;
  if (renderer) {
    return renderer({ conn, dbName, schema, table, item, onClose, reloadNode });
  }

  // 默认：编辑连接（仅连接节点）
  return conn && loadConnection(item.id) ? (
    <NewConnectionModal initial={conn} onClose={onClose} />
  ) : null;
}
