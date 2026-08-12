import { lazy, Suspense } from 'react';
import type { ModuleMeta } from '../types';
import {
  SIDEBAR_RELOAD_EVENT,
  LEAF_OPEN_EVENT,
  OPEN_SQL_CONSOLE_EVENT,
  decodeIdPart,
  parseTableTab
} from '../types';
import { dbKindMeta } from '@shared/types';
import type { DbConnectionConfig } from '@shared/types';
import { DatabaseIcon, TableIcon, TerminalIcon } from '@/components/icons';
import { showToast } from '@/utils/toast';
import {
  notifyDriverDownloadDone,
  notifyDriverDownloading
} from '@/components/ui/driverDownloadEvents';
import { DbBrandIcon } from '@/components/ui/DbBrandIcon';
import { ReconnectButton } from './components/ReconnectButton';
import { PickDbButton } from './components/PickDbButton';
import { PickSchemaButton } from './components/PickSchemaButton';
import { dbNodeId, listDatabasesOf, loadTablesOf } from './dbTree';
import {
  deleteConnection,
  getCurrentConnectionId,
  isDbDriverInstalled,
  loadConnection,
  loadConnections,
  notifyDriversChanged,
  refreshDbDriverStatus,
  resolveSelectedConn,
  setCurrentConnectionId,
  subscribeConnections,
  subscribeDbState
} from './store';

// 重组件懒加载：新建连接弹窗（NewDialog + 右键编辑共用）与右键弹窗集仅在用到时下载代码
const NewConnectionModal = lazy(() =>
  import('./components/NewConnectionModal').then((m) => ({ default: m.NewConnectionModal }))
);
const DbContextDialog = lazy(() =>
  import('./renderDialogs').then((m) => ({ default: m.DbContextDialog }))
);

/**
 * 数据库模块注册。
 * 侧栏条目为保存的连接配置（动态源）；点击条目进入连接面板。
 * 树逻辑见 dbTree.ts，右键弹窗见 renderDialogs.tsx（本文件只做注册与装配）。
 */

// 模块加载时预取驱动安装状态（右键菜单「下载驱动」disabled 判断；下载成功后由 notifyDriversChanged 刷新）
void refreshDbDriverStatus();

/** 支持 SQL 控制台的数据库类型（mongo/es/redis 走各自的 JSON filter / 命令 / DSL 视图） */
const SQL_CONSOLE_KINDS = new Set(['mysql', 'postgres', 'mssql']);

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
  // 侧栏头部操作：重新连接（选中连接时）+ 新建 SQL 控制台（仅关系型）
  renderHeaderAction: (selectedId) => {
    const conn = resolveSelectedConn(selectedId);
    // mongo/es/redis 连接不开放 SQL 控制台（无对应方言，执行必然报错）
    const canSql = conn !== undefined && SQL_CONSOLE_KINDS.has(conn.kind);
    return (
      <>
        {conn && <ReconnectButton conn={conn} />}
        {canSql && (
          <button
            className="sidebar-new"
            title="新建 SQL 控制台"
            onClick={() => {
              window.dispatchEvent(new CustomEvent(OPEN_SQL_CONSOLE_EVENT, { detail: conn.id }));
            }}
          >
            <TerminalIcon size={14} />
          </button>
        )}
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
      const dbName = decodeIdPart(database);
      // 未连接 → 自动连接（与双击表行为一致），连接成功后再加载表
      if (getCurrentConnectionId() !== connId) {
        const config = loadConnection(connId);
        if (config) {
          const res = await window.yolen.connectDb(config);
          if (res.ok) {
            setCurrentConnectionId(connId);
          } else {
            // 连接失败：展示具体原因（如密码错误 / 驱动未安装），不误导为「未连接」
            return [
              {
                id: `hint|${connId}|${database}`,
                name: '连接失败',
                subtitle: res.error ?? '请检查连接配置后重试',
                description: ''
              }
            ];
          }
        }
      }
      return loadTablesOf(connId, dbName, getCurrentConnectionId() === connId);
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
      const driverInstalled = isDbDriverInstalled(conn.kind);
      return [
        { label: '新建数据库', kind: 'dialog', dialogKey: 'create-db' },
        // 驱动未安装时可从此处直接下载（已安装则置灰）
        {
          label: driverInstalled ? '驱动已就绪' : '下载驱动',
          disabled: driverInstalled,
          onSelect: () => {
            void (async () => {
              // 派发下载中事件（全局 Modal 提示），完成后再关闭
              notifyDriverDownloading(dbKindMeta(conn.kind).label);
              try {
                const res = await window.yolen.ensureDbDriver(conn.kind);
                if (res.ok) {
                  notifyDriversChanged();
                  showToast(`${dbKindMeta(conn.kind).label} 驱动已就绪`);
                } else {
                  showToast(`驱动下载失败：${res.error ?? '未知错误'}`, 'error');
                }
              } catch (e) {
                showToast(`驱动下载失败：${String(e)}`, 'error');
              } finally {
                notifyDriverDownloadDone();
              }
            })();
          }
        },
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
      // mysql / postgres / mssql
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
      // mysql / postgres / mssql 表节点（mssql 含视图，删除时按对象类型判定 DROP TABLE/VIEW）
      if (c.kind === 'mysql' || c.kind === 'postgres' || c.kind === 'mssql') {
        return [
          { label: '清空表', danger: true, kind: 'dialog', dialogKey: 'truncate-table' },
          { label: '删除表', danger: true, kind: 'dialog', dialogKey: 'drop-table' }
        ];
      }
    }
    return null;
  },
  // 右键菜单 dialog 弹窗渲染（拆分至 renderDialogs.tsx，保持注册文件聚焦；
  // 懒加载组件挂起时静默等待，不闪空白弹窗）
  renderContextDialog: (item, onClose, dialogKey) => (
    <Suspense fallback={null}>
      <DbContextDialog item={item} onClose={onClose} dialogKey={dialogKey} />
    </Suspense>
  ),
  // 侧栏节点右侧操作按钮：连接节点 = 选库；PG/mssql 库节点 = 选 schema（其余节点不显示）
  renderItemAction: (item) => {
    if (loadConnection(item.id)) return <PickDbButton connId={item.id} />;
    if (item.id.startsWith('db|')) {
      const [, connId, database] = item.id.split('|');
      const c = connId ? loadConnection(connId) : undefined;
      if (c && (c.kind === 'postgres' || c.kind === 'mssql') && database) {
        return <PickSchemaButton connId={connId} database={decodeIdPart(database)} />;
      }
    }
    return null;
  },
  // 双击：表 → 通知 App 打开标签页；ES 索引（db 层即索引）→ 同表；连接/库节点 → 自动连接并展开加载
  onDoubleClick: (item) => {
    void (async () => {
      try {
        // ES 索引节点：db 层即索引，双击打开文档视图（id 用 table 格式，database=索引名）
        const conn = loadConnection(item.id);
        if (conn?.kind === 'es' && item.id.startsWith('db|')) {
          const [, , index] = item.id.split('|');
          const indexName = decodeIdPart(index);
          if (!indexName) return;
          window.dispatchEvent(
            new CustomEvent(LEAF_OPEN_EVENT, {
              detail: `table|${conn.id}|${indexName}||${indexName}`
            })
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
        // 未连接 → 自动连接（连接成功后触发状态订阅刷新；库节点的子表由展开时 loadChildren 自动连接兜底）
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
        // 连接节点：双击重载整棵子树（加载库列表并展开）。
        // 库节点（db|）不重载——否则已选中的库每次单击都会「收起→展开」闪动
        if (loadConnection(item.id)) {
          window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: item.id }));
        }
      } catch (e) {
        // 双击自动连接异常：提示用户（失败细节面板会展示）
        showToast(`连接异常：${String(e)}`, 'error');
      }
    })();
  }
};

/**
 * 跨模块公共入口：已保存的数据库连接列表（供 settings「数据清理」等模块统计与断开使用）。
 * 其他模块如需数据库能力，一律走本入口，禁止直接 import 本模块内部 store。
 */
export function loadDbConnections(): DbConnectionConfig[] {
  return loadConnections();
}

/**
 * 跨模块公共入口：按 id 查询数据库连接（供 app 壳标签页标题等显示使用）。
 * 其他模块如需数据库能力，一律走本入口，禁止直接 import 本模块内部 store。
 */
export function loadConnectionById(id: string): DbConnectionConfig | undefined {
  return loadConnection(id);
}
