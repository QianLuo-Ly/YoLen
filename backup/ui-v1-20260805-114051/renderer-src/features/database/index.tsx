import { useState } from 'react';
import type { ModuleMeta } from '../types';
import { SIDEBAR_RELOAD_EVENT, LEAF_OPEN_EVENT } from '../types';
import type { ModuleItem } from '@shared/types';
import type { DbKind } from '@shared/types';
import { DatabaseIcon, ListSelectIcon, TableIcon } from '@/components/icons';
import { DbBrandIcon } from './components/DbBrandIcon';
import { NewConnectionModal } from './components/NewConnectionModal';
import { PickDatabaseModal } from './components/PickDatabaseModal';
import {
  deleteConnection,
  getCurrentConnectionId,
  getTreeCache,
  loadConnection,
  loadConnections,
  saveTreeCache,
  setCurrentConnectionId,
  subscribeConnections,
  subscribeDbState
} from './store';

/** 侧栏连接条目上的「选择数据库」按钮（带自身弹窗状态） */
function PickDbButton({ connId }: { connId: string }) {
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

/** 解析表列表条目（MySQL 纯表名；PostgreSQL 为 "schema|table"，兼容旧缓存纯表名） */
function parseTableEntries(
  kind: DbKind,
  items: string[]
): { schema: string; table: string }[] {
  if (kind === 'mysql') return items.map((t) => ({ schema: '', table: t }));
  return items.map((t) => {
    const idx = t.indexOf('|');
    return idx >= 0
      ? { schema: t.slice(0, idx), table: t.slice(idx + 1) }
      : { schema: 'public', table: t };
  });
}

/**
 * 获取某连接的数据库列表。
 * 在线：拉取并写缓存；未连接：复用缓存。失败返回 null（区分"真的没库"）。
 */
async function listDatabasesOf(connId: string, connected: boolean): Promise<string[] | null> {
  if (connected) {
    const result = await window.yolen.listDbDatabases(connId);
    if (!result.ok) return null;
    saveTreeCache(connId, result.items, getTreeCache(connId)?.tables ?? {});
    return result.items;
  }
  return getTreeCache(connId)?.databases ?? [];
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
  const kind = loadConnection(connId)?.kind ?? 'mysql';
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
    if (!result.ok) return hint(result.error ?? '加载失败', '请先连接数据库');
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
  if (groups.size === 0) return hint('该库下没有表', '');
  // 单 schema：平铺表节点（MySQL / 只有 public 的 PostgreSQL，保持原有层级）
  if (groups.size === 1) {
    const [schema, tables] = [...groups.entries()][0];
    return tables.map((t) => toTableNode(schema, t));
  }
  // 多 schema：库节点下展示 schema 分组，表作为静态 children（展开无需再次请求）
  return [...groups.entries()].map(([schema, tables]) => ({
    id: schemaNodeId(connId, database, schema),
    name: schema,
    description: schema,
    children: tables.map((t) => toTableNode(schema, t))
  }));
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
      // 未选定 → 默认只展示前两个库（避免全量展开），其余库用右侧按钮选择
      const all = await listDatabasesOf(conn.id, connected);
      if (all === null) {
        return [
          {
            id: `hint|${conn.id}`,
            name: '获取数据库列表失败',
            subtitle: '请检查连接后重试',
            description: ''
          }
        ];
      }
      if (all.length === 0) {
        return [
          {
            id: `hint|${conn.id}`,
            name: connected ? '服务器上没有数据库' : '连接未建立',
            subtitle: connected ? '请先连接此数据库' : '请先连接此数据库',
            description: ''
          }
        ];
      }
      const shown = all.slice(0, 2).map((db) => ({
        id: dbNodeId(conn.id, db),
        name: db,
        description: db
      }));
      if (all.length > 2) {
        shown.push({
          id: `more|${conn.id}`,
          name: `还有 ${all.length - 2} 个数据库`,
          description: ''
        });
      }
      return shown;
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
  // 右键菜单：编辑 / 删除连接
  contextMenuItems: (item) => {
    if (!loadConnection(item.id)) return null;
    return [
      { label: '编辑连接', kind: 'dialog' },
      {
        label: '删除连接',
        danger: true,
        onSelect: () => deleteConnection(item.id)
      }
    ];
  },
  // 右键「编辑连接」弹窗（预填连接配置）
  renderContextDialog: (item, onClose) => {
    const connection = loadConnection(item.id);
    return connection ? <NewConnectionModal initial={connection} onClose={onClose} /> : null;
  },
  // 侧栏连接条目右侧的「选择数据库」按钮（点开弹窗选库，避免展开所有库）
  renderItemAction: (item) => <PickDbButton connId={item.id} />,
  // 双击：表 → 通知 App 打开标签页；连接/库节点 → 自动连接并展开加载
  onDoubleClick: (item) => {
    void (async () => {
      // 表节点：通知 App 加入顶部标签栏并激活（App 渲染数据视图）
      if (item.id.startsWith('table|')) {
        window.dispatchEvent(new CustomEvent(LEAF_OPEN_EVENT, { detail: item.id }));
        return;
      }
      const conn = loadConnection(item.id);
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
  },
  todo: ['连接配置管理', 'MySQL / PostgreSQL 驱动', 'SQL 编辑器与结果表格', '表结构浏览']
};
