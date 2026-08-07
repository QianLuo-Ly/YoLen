import type { ModuleMeta } from '../types';
import {
  SIDEBAR_RELOAD_EVENT,
  LEAF_OPEN_EVENT,
  OPEN_SQL_CONSOLE_EVENT,
  parseTableTab
} from '../types';
import type { ModuleItem } from '@shared/types';
import type { DbKind } from '@shared/types';
import { DatabaseIcon, TableIcon, TerminalIcon } from '@/components/icons';
import { showToast } from '@/utils/toast';
import { DbBrandIcon } from './components/DbBrandIcon';
import { ReconnectButton } from './components/ReconnectButton';
import { ConfirmActionModal } from './components/ConfirmActionModal';
import { CreateCollectionModal } from './components/CreateCollectionModal';
import { CreateDatabaseModal } from './components/CreateDatabaseModal';
import { NewConnectionModal } from './components/NewConnectionModal';
import { NewRedisKeyModal } from './components/NewRedisKeyModal';
import { tableRef, quoteIdent } from './components/sql';
import { PickDbButton } from './components/PickDbButton';
import { PickSchemaButton } from './components/PickSchemaButton';
import {
  deleteConnection,
  getCurrentConnectionId,
  getTreeCache,
  loadConnection,
  loadConnections,
  resolveSelectedConn,
  saveTreeCache,
  setCurrentConnectionId,
  subscribeConnections,
  subscribeDbState
} from './store';

/** 树形节点 id 编码：库 / schema / 表（用 | 分隔，兼容名称含特殊字符） */
function dbNodeId(connId: string, database: string): string {
  return `db|${connId}|${database}`;
}

function schemaNodeId(connId: string, database: string, schema: string): string {
  return `schema|${connId}|${database}|${schema}`;
}

/** 表节点：MySQL 的 schema 段为空（table|connId|database||table） */
function tableNodeId(connId: string, database: string, schema: string, table: string): string {
  return `table|${connId}|${database}|${schema}|${table}`;
}

/** 解析表列表条目（MySQL / MongoDB / Redis 为纯名；PostgreSQL 为 "schema|table"，兼容旧缓存纯表名） */
function parseTableEntries(kind: DbKind, items: string[]): { schema: string; table: string }[] {
  if (kind === 'mysql' || kind === 'mongodb' || kind === 'redis') {
    return items.map((t) => ({ schema: '', table: t }));
  }
  return items.map((t) => {
    const idx = t.indexOf('|');
    return idx >= 0
      ? { schema: t.slice(0, idx), table: t.slice(idx + 1) }
      : { schema: 'public', table: t };
  });
}

/**
 * 获取某连接的数据库列表。
 * 在线：拉取并写缓存；未连接：复用缓存。
 * 返回 { items: null, error } 表示获取失败（连接正常但列表查询报错，如权限不足）；
 * items 为空数组表示服务器上确实没有数据库。
 */
async function listDatabasesOf(
  connId: string,
  connected: boolean
): Promise<{ items: string[] | null; error?: string }> {
  if (connected) {
    const result = await window.yolen.listDbDatabases(connId);
    if (!result.ok) return { items: null, error: result.error };
    saveTreeCache(connId, result.items, getTreeCache(connId)?.tables ?? {});
    return { items: result.items };
  }
  return { items: getTreeCache(connId)?.databases ?? [] };
}

/**
 * 加载指定库的表列表（在线：拉取并写缓存；未连接：复用缓存）。
 * 单 schema 平铺表节点；多 schema（PostgreSQL）返回 schema 分组节点（表为静态 children）。
 */
async function loadTablesOf(
  connId: string,
  database: string,
  connected: boolean
): Promise<ModuleItem[]> {
  const hint = (name: string, subtitle: string): ModuleItem[] => [
    { id: `hint|${connId}|${database}`, name, subtitle, description: '' }
  ];
  const conn = loadConnection(connId);
  const kind = conn?.kind ?? 'mysql';
  const toTableNode = (schema: string, table: string): ModuleItem => ({
    id: tableNodeId(connId, database, schema, table),
    name: table,
    description: table,
    // 数据表暂不支持下钻展开
    expandable: false,
    // 单击不选中（无查看内容），双击才打开数据
    selectable: false
  });

  let entries: { schema: string; table: string }[];
  if (connected) {
    const result = await window.yolen.listDbTables(connId, database);
    // 连接正常但查询报错（如权限不足）：展示具体原因，不误导为「未连接」
    if (!result.ok) return hint(result.error ?? '加载失败', '请检查服务器状态后重试');
    // 在线结果写缓存（增量更新，不丢其他库）
    const prev = getTreeCache(connId);
    if (prev) {
      saveTreeCache(connId, prev.databases, { ...prev.tables, [database]: result.items });
    } else {
      saveTreeCache(connId, [database], { [database]: result.items });
    }
    entries = parseTableEntries(kind, result.items);
  } else {
    // 未连接：复用缓存表
    const cached = getTreeCache(connId)?.tables?.[database];
    if (!cached) return hint('连接未建立', '请先连接数据库');
    entries = parseTableEntries(kind, cached);
  }

  // 按 schema 分组
  const groups = new Map<string, string[]>();
  for (const e of entries) {
    const list = groups.get(e.schema) ?? [];
    list.push(e.table);
    groups.set(e.schema, list);
  }
  // 用户配置了选中的 schema（PG/mssql 的「选择 schema」按钮）：只展示选中的
  const chosen = conn?.schemas?.[database];
  if (chosen && chosen.length > 0) {
    for (const key of [...groups.keys()]) {
      if (!chosen.includes(key)) groups.delete(key);
    }
  }
  if (groups.size === 0) return hint('该库下没有表', '');
  // 有 schema 层级概念的类型（PostgreSQL / SQL Server），即使只有一个 schema 也要展示；
  // MySQL / MongoDB / Redis 无 schema 概念，单 schema 时平铺表节点
  const hasSchemas = kind === 'postgres' || kind === 'mssql';
  if (groups.size === 1 && !hasSchemas) {
    const [schema, tables] = [...groups.entries()][0];
    return tables.map((t) => toTableNode(schema, t));
  }
  // 多 schema / 有 schema 概念的类型：库节点下展示 schema 分组，表作为静态 children（展开无需再次请求）
  const schemaNodes: ModuleItem[] = [...groups.entries()].map(([schema, tables]) => ({
    id: schemaNodeId(connId, database, schema),
    name: schema,
    description: schema,
    children: tables.map((t) => toTableNode(schema, t))
  }));
  // 单 schema 但有层级概念（PG/mssql 只有 public）：schema 节点默认展开
  if (groups.size === 1 && hasSchemas) {
    schemaNodes[0].expandable = true;
  }
  return schemaNodes;
}

/**
 * 数据库模块注册。
 * 侧栏条目为保存的连接配置（动态源）；点击条目进入连接面板。
 */
export const databaseModule: ModuleMeta = {
  key: 'database',
  label: '数据库',
  description: '多数据库客户端（MySQL / PostgreSQL 连接与 SQL 查询）',
  icon: <DatabaseIcon />,
  items: [],
  getDynamicItems: () => {
    const currentId = getCurrentConnectionId();
    return loadConnections().map((c) => ({
      id: c.id,
      name: c.name,
      status: c.id === currentId ? ('online' as const) : ('offline' as const),
      description: `${c.user}@${c.host}:${c.port}/${c.databases.length ? c.databases.join('、') : '(未选库)'}`
    }));
  },
  subscribeItems: (listener) => {
    // 连接配置变更 + 运行时连接状态变更都触发侧栏刷新（状态点联动）
    const unsubConfig = subscribeConnections(listener);
    const unsubState = subscribeDbState(listener);
    return () => {
      unsubConfig();
      unsubState();
    };
  },
  NewDialog: NewConnectionModal,
  // 侧栏头部操作：重新连接（选中连接时）+ 新建 SQL 控制台
  renderHeaderAction: (selectedId) => {
    const conn = resolveSelectedConn(selectedId);
    return (
      <>
        {conn && <ReconnectButton conn={conn} />}
        <button
          className="sidebar-new"
          title="新建 SQL 控制台"
          onClick={() => {
            const target = conn ?? loadConnections()[0];
            if (!target) {
              showToast('请先新建数据库连接', 'error');
              return;
            }
            window.dispatchEvent(new CustomEvent(OPEN_SQL_CONSOLE_EVENT, { detail: target.id }));
          }}
        >
          <TerminalIcon size={14} />
        </button>
      </>
    );
  },
  // 树形加载：连接 → （库 → ）表（在线时刷新并写缓存；未连接时复用缓存）
  loadChildren: async (item) => {
    // 连接节点
    const conn = loadConnection(item.id);
    if (conn) {
      const connected = getCurrentConnectionId() === conn.id;
      // 已选定数据库 → 下一层展示这些数据库（各自展开才加载表，保持「连接→库→表」结构）
      if (conn.databases.length > 0) {
        return conn.databases.map((db) => ({
          id: dbNodeId(conn.id, db),
          name: db,
          description: db
        }));
      }
      // 未选定 → 展示全部数据库（全部展开避免遗漏；需要精确挑选可用右侧「选择数据库」按钮）
      const list = await listDatabasesOf(conn.id, connected);
      if (list.items === null) {
        // 连接正常但列表查询报错（如账号无 SHOW DATABASES 权限）：展示具体原因
        return [
          {
            id: `hint|${conn.id}`,
            name: '数据库列表获取失败',
            subtitle: list.error ?? '请检查连接后重试',
            description: ''
          }
        ];
      }
      if (list.items.length === 0) {
        return [
          {
            id: `hint|${conn.id}`,
            name: connected ? '服务器上没有数据库' : '连接未建立',
            subtitle: connected ? '请先连接此数据库' : '请先连接此数据库',
            description: ''
          }
        ];
      }
      return list.items.map((db) => ({
        id: dbNodeId(conn.id, db),
        name: db,
        description: db
      }));
    }
    // 数据库节点 → 表列表（多 schema 时返回 schema 分组节点）
    if (item.id.startsWith('db|')) {
      const [, connId, database] = item.id.split('|');
      return loadTablesOf(connId, database, getCurrentConnectionId() === connId);
    }
    // schema 节点：表已作为静态 children 随节点下发，无需再次请求
    if (item.id.startsWith('schema|')) {
      return null;
    }
    return null;
  },
  // 树形叶子节点（表）：数据视图由 App 多表标签页渲染（renderSelected 不处理表）
  renderSelected: () => null,
  // 连接条目不再渲染右侧 SQL 面板（双击表直接在右侧展示数据表格）
  renderItem: () => null,
  // 连接条目图标：品牌 logo（MySQL 海豚 / PostgreSQL 大象）；库 → 数据库图标；表 → 表格图标
  renderItemIcon: (item) => {
    const conn = loadConnection(item.id);
    if (conn) return <DbBrandIcon kind={conn.kind} size={26} />;
    if (item.id.startsWith('table|')) return <TableIcon size={20} />;
    if (item.id.startsWith('schema|')) return <DatabaseIcon size={18} />;
    if (item.id.startsWith('db|')) return <DatabaseIcon size={20} />;
    return null;
  },
  // 右键菜单：连接节点 = 建库/编辑/删除；库节点（含 ES 索引）= 建集合/建 Key/删除；集合与 Key 节点 = 删除
  contextMenuItems: (item) => {
    // 连接节点
    const conn = loadConnection(item.id);
    if (conn) {
      return [
        { label: '新建数据库', kind: 'dialog', dialogKey: 'create-db' },
        { label: '属性', kind: 'dialog' },
        {
          label: '删除连接',
          danger: true,
          onSelect: () => {
            // 先断开主进程真实连接（防泄漏，与 SSH 模块删除行为一致），再删配置
            void window.yolen.disconnectDb(item.id);
            deleteConnection(item.id);
          }
        }
      ];
    }
    // db 节点：MySQL/PG/MongoDB 库 或 Redis db 编号 或 ES 索引
    if (item.id.startsWith('db|')) {
      const [, connId, name] = item.id.split('|');
      const c = connId ? loadConnection(connId) : undefined;
      if (!c || !name) return null;
      if (c.kind === 'es') {
        return [{ label: '删除索引', danger: true, kind: 'dialog', dialogKey: 'delete-index' }];
      }
      if (c.kind === 'mongodb') {
        return [{ label: '新建集合', kind: 'dialog', dialogKey: 'create-collection' }];
      }
      if (c.kind === 'redis') {
        return [{ label: '新建 Key', kind: 'dialog', dialogKey: 'create-key' }];
      }
      // mysql / postgres
      return [{ label: '删除数据库', danger: true, kind: 'dialog', dialogKey: 'delete-db' }];
    }
    // table 节点：MongoDB 集合 / Redis Key / MySQL/PG 表
    if (item.id.startsWith('table|')) {
      const parsed = parseTableTab(item.id);
      const c = parsed ? loadConnection(parsed.connId) : undefined;
      if (!c || !parsed) return null;
      if (c.kind === 'mongodb') {
        return [
          { label: '删除集合', danger: true, kind: 'dialog', dialogKey: 'delete-collection' }
        ];
      }
      if (c.kind === 'redis') {
        return [{ label: '删除 Key', danger: true, kind: 'dialog', dialogKey: 'delete-key' }];
      }
      // mysql / postgres 表节点
      if (c.kind === 'mysql' || c.kind === 'postgres') {
        return [
          { label: '清空表', danger: true, kind: 'dialog', dialogKey: 'truncate-table' },
          { label: '删除表', danger: true, kind: 'dialog', dialogKey: 'drop-table' }
        ];
      }
    }
    return null;
  },
  // 右键菜单 dialog 弹窗：新建数据库 / 新建集合 / 新建 Key / 删除集合 / 删除索引 / 删除库 / 编辑连接
  renderContextDialog: (item, onClose, dialogKey) => {
    // 解析节点所属连接（连接节点自身或 db/table 节点的 connId 段）
    const connId = loadConnection(item.id) ? item.id : (item.id.split('|')[1] ?? null);
    const conn = connId ? loadConnection(connId) : undefined;
    const [, , dbOrIndex, , tableName] = item.id.split('|');
    const reloadNode = (nodeId: string) => {
      window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: nodeId }));
    };
    switch (dialogKey) {
      case 'create-db':
        return loadConnection(item.id) ? (
          <CreateDatabaseModal connId={item.id} onClose={onClose} />
        ) : null;
      case 'create-collection':
        return conn && dbOrIndex ? (
          <CreateCollectionModal connId={conn.id} database={dbOrIndex} onClose={onClose} />
        ) : null;
      case 'create-key':
        return conn ? (
          <NewRedisKeyModal connId={conn.id} database={dbOrIndex} onClose={onClose} />
        ) : null;
      case 'delete-collection':
        return conn && dbOrIndex && tableName ? (
          <ConfirmActionModal
            title="删除集合"
            message={
              <>
                确定删除集合 <code>{tableName}</code> 吗？集合内全部文档将一并删除且不可恢复。
              </>
            }
            onConfirm={async () => {
              const res = await window.yolen.mongoWrite(
                conn.id,
                'dropCollection',
                dbOrIndex,
                tableName,
                null
              );
              if (!res.ok) throw new Error(res.error ?? '删除集合失败');
              reloadNode(`db|${conn.id}|${dbOrIndex}`);
              onClose();
            }}
            onClose={onClose}
          />
        ) : null;
      case 'delete-index':
        return conn && dbOrIndex ? (
          <ConfirmActionModal
            title="删除索引"
            message={
              <>
                确定删除索引 <code>{dbOrIndex}</code> 吗？索引及其全部文档将一并删除且不可恢复。
              </>
            }
            onConfirm={async () => {
              const res = await window.yolen.esWrite(conn.id, 'deleteIndex', dbOrIndex, null);
              if (!res.ok) throw new Error(res.error ?? '删除索引失败');
              reloadNode(conn.id);
              onClose();
            }}
            onClose={onClose}
          />
        ) : null;
      case 'delete-db':
        return conn && dbOrIndex ? (
          <ConfirmActionModal
            title="删除数据库"
            message={
              <>
                确定删除数据库 <code>{dbOrIndex}</code> 吗？该操作不可恢复。
              </>
            }
            onConfirm={async () => {
              if (conn.kind === 'mongodb') {
                // MongoDB：dropDatabase（连同所有集合一并删除）
                const res = await window.yolen.mongoWrite(
                  conn.id,
                  'dropDatabase',
                  dbOrIndex,
                  '',
                  null
                );
                if (!res.ok) throw new Error(res.error ?? '删除数据库失败');
              } else {
                const ident = quoteIdent(conn.kind, dbOrIndex);
                const res = await window.yolen.queryDb(conn.id, `DROP DATABASE ${ident}`);
                if (!res.ok) throw new Error(res.error ?? '删除数据库失败');
              }
              reloadNode(conn.id);
              onClose();
            }}
            onClose={onClose}
          />
        ) : null;
      case 'truncate-table':
      case 'drop-table': {
        const parsed = parseTableTab(item.id);
        if (!conn || !parsed) return null;
        const isTruncate = dialogKey === 'truncate-table';
        const target = tableRef(conn.kind, parsed.database, parsed.table, parsed.schema);
        return (
          <ConfirmActionModal
            title={isTruncate ? '清空表' : '删除表'}
            message={
              <>
                确定{isTruncate ? '清空' : '删除'}表 <code>{parsed.table}</code> 吗？
                {isTruncate
                  ? '将删除全部数据（保留表结构）。'
                  : '表结构与数据将一并删除且不可恢复。'}
              </>
            }
            confirmLabel={isTruncate ? '确认清空' : '确认删除'}
            onConfirm={async () => {
              const res = await window.yolen.queryDb(
                conn.id,
                `${isTruncate ? 'TRUNCATE TABLE' : 'DROP TABLE'} ${target}`
              );
              if (!res.ok) throw new Error(res.error ?? (isTruncate ? '清空失败' : '删除失败'));
              reloadNode(`db|${conn.id}|${parsed.database}`);
              onClose();
            }}
            onClose={onClose}
          />
        );
      }
      case 'delete-key':
        return conn && tableName ? (
          <ConfirmActionModal
            title="删除 Key"
            message={
              <>
                确定删除 Redis Key <code>{tableName}</code> 吗？
              </>
            }
            onConfirm={async () => {
              const res = await window.yolen.queryDb(conn.id, `DEL ${JSON.stringify(tableName)}`);
              if (!res.ok) throw new Error(res.error ?? '删除失败');
              reloadNode(`db|${conn.id}|${dbOrIndex}`);
              onClose();
            }}
            onClose={onClose}
          />
        ) : null;
      default:
        // 编辑连接（仅连接节点）
        return conn && loadConnection(item.id) ? (
          <NewConnectionModal initial={conn} onClose={onClose} />
        ) : null;
    }
  },
  // 侧栏节点右侧操作按钮：连接节点 = 选库；PG/mssql 库节点 = 选 schema（其余节点不显示）
  renderItemAction: (item) => {
    if (loadConnection(item.id)) return <PickDbButton connId={item.id} />;
    if (item.id.startsWith('db|')) {
      const [, connId, database] = item.id.split('|');
      const c = connId ? loadConnection(connId) : undefined;
      if (c && (c.kind === 'postgres' || c.kind === 'mssql') && database) {
        return <PickSchemaButton connId={connId} database={database} />;
      }
    }
    return null;
  },
  // 双击：表 → 通知 App 打开标签页；ES 索引（db 层即索引）→ 同表；连接/库节点 → 自动连接并展开加载
  onDoubleClick: (item) => {
    void (async () => {
      // ES 索引节点：db 层即索引，双击打开文档视图（id 用 table 格式，database=索引名）
      const conn = loadConnection(item.id);
      if (conn?.kind === 'es' && item.id.startsWith('db|')) {
        const [, , index] = item.id.split('|');
        if (!index) return;
        window.dispatchEvent(
          new CustomEvent(LEAF_OPEN_EVENT, { detail: `table|${conn.id}|${index}||${index}` })
        );
        return;
      }
      // 表节点：通知 App 加入顶部标签栏并激活（App 渲染数据视图）
      if (item.id.startsWith('table|')) {
        window.dispatchEvent(new CustomEvent(LEAF_OPEN_EVENT, { detail: item.id }));
        return;
      }
      const connId = conn ? conn.id : item.id.startsWith('db|') ? item.id.split('|')[1] : null;
      if (!connId) return;
      // 未连接 → 自动连接
      if (getCurrentConnectionId() !== connId) {
        const config = loadConnection(connId);
        if (!config) return;
        const res = await window.yolen.connectDb(config);
        if (res.ok) {
          setCurrentConnectionId(connId);
        } else {
          return; // 连接失败，保持现状（面板可看错误）
        }
      }
      // 展开并重载该节点（库 → 表；连接 → 库列表）
      window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: item.id }));
    })();
  }
};
