import { lazy, Suspense } from 'react';
import type { ContextMenuItem, ModuleMeta } from '../types';
import {
  SIDEBAR_RELOAD_EVENT,
  LEAF_OPEN_EVENT,
  OPEN_SQL_CONSOLE_EVENT,
  decodeIdPart,
  parseTableTab,
  type OpenSqlConsolePayload
} from '../types';
import { dbKindCapabilities, dbKindMeta } from '@shared/types';
import { fluxMeasurementPreview, fluxQuote } from '@shared/utils';
import type { DbConnectionConfig } from '@shared/types';
import {
  CheckIcon,
  CodeIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  FolderIcon,
  KeyIcon,
  PencilIcon,
  RefreshIcon,
  TableIcon,
  TerminalIcon,
  TrashIcon
} from '@/components/icons';
import { ConnectionGroupDialog, SidebarGroupAction } from '@/components/ui/ConnectionGroups';
import {
  GROUP_DIALOG_KEYS,
  MOVE_TO_GROUP_MENU,
  groupMenuItems,
  isGroupNodeId
} from '@/utils/connectionGroups';
import { showToast } from '@/utils/toast';
import { copyTextWithToast } from '@/utils/clipboard';
import {
  notifyDriverDownloadDone,
  notifyDriverDownloading
} from '@/components/ui/driver/driverDownloadEvents';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';
import { PickDbButton } from './components/controls/PickDbButton';
import { PickSchemaButton } from './components/controls/PickSchemaButton';
import { dbNodeId, hintItem, listDatabasesOf, loadTablesOf } from './dbTree';
import {
  dbGroups,
  deleteConnection,
  ensureConnected,
  isDbConnectedLocal,
  isDbDriverInstalled,
  loadConnection,
  loadConnections,
  notifyDriversChanged,
  reconnectConnection,
  refreshConnectedIds,
  refreshDbDriverStatus,
  replaceConnectedIds,
  subscribeConnections,
  subscribeDbState
} from './store';
import { messageOf } from '@shared/utils';

// 重组件懒加载：新建连接弹窗（NewDialog + 右键编辑共用）与右键弹窗集仅在用到时下载代码
const NewConnectionModal = lazy(() =>
  import('./components/modals/NewConnectionModal').then((m) => ({ default: m.NewConnectionModal }))
);
const DbContextDialog = lazy(() =>
  import('./components/renderDialogs').then((m) => ({ default: m.DbContextDialog }))
);

/**
 * 数据库模块注册。
 * 侧栏条目为保存的连接配置（动态源）；点击条目进入连接面板。
 * 树逻辑见 dbTree.ts，右键弹窗见 renderDialogs.tsx（本文件只做注册与装配）。
 */

// 模块加载时预取驱动安装状态（右键菜单「下载驱动」disabled 判断；下载成功后由 notifyDriversChanged 刷新）
void refreshDbDriverStatus();
// 从主进程拉取已建立连接（渲染层 HMR 重载后补齐状态点；正常路径由 DB_CONNECTED_CHANGED 推送维持）
void refreshConnectedIds();

/** 打开 SQL 控制台并绑定库/schema（头部按钮与右键菜单共用，payload 见 OpenSqlConsolePayload） */
function openSqlConsole(
  connId: string,
  database?: string,
  schema?: string,
  initialSql?: string
): void {
  const payload: OpenSqlConsolePayload = { connId, database, schema, initialSql };
  window.dispatchEvent(
    new CustomEvent<OpenSqlConsolePayload>(OPEN_SQL_CONSOLE_EVENT, { detail: payload })
  );
}

/**
 * 右键「刷新」菜单项：重载指定节点的子树并自动展开（与双击连接节点同一路径）。
 *
 * 注意传哪个节点 id：Sidebar 的监听会调 `loadChildren({ id })`，
 * 而 schema 节点没有异步子节点（loadChildren 返回 null，表是同库下发的），
 * 所以 schema 上的刷新必须指向**所属库节点**，否则点了什么都不会发生。
 */
function reloadNodeItem(nodeId: string): ContextMenuItem {
  return {
    label: '刷新',
    icon: <RefreshIcon size={14} />,
    onSelect: () => {
      window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: nodeId }));
    }
  };
}

export const databaseModule: ModuleMeta = {
  key: 'database',
  label: '数据库',
  description: '多数据库客户端（MySQL / PostgreSQL / ClickHouse 等连接与 SQL 查询）',
  icon: <DatabaseIcon />,
  items: [],
  /** 分组节点默认展开：连接列表与改造前一样一眼可见（新分组创建后仍收起，与 API 调试一致） */
  defaultExpandedIds: () => dbGroups.nodeIds(),
  // 顶栏首个节点是分组容器（不可选中），默认选中要落到第一个真实连接
  firstSelectableId: () => dbGroups.firstConnectionId(),
  getDynamicItems: () => {
    // 侧栏按「分组 → 连接」展示：旧配置无 groupId，统一落在「未分组」
    return dbGroups.buildTree((c) => {
      // SQLite 文件型数据库：侧栏描述用文件路径（无 user@host:port 概念）
      const description = dbKindMeta(c.kind).fileBased
        ? c.filePath || '(未指定文件)'
        : `${c.user}@${c.host}:${c.port}/${c.databases.length ? c.databases.join('、') : '(未选库)'}`;
      return {
        id: c.id,
        name: c.name,
        status: isDbConnectedLocal(c.id) ? ('online' as const) : ('offline' as const),
        description
      };
    });
  },
  subscribeItems: (listener) => {
    // 连接配置变更 + 连接池状态变更 + 分组增删改都触发侧栏刷新（状态点多连接联动）
    const unsubConfig = subscribeConnections(listener);
    const unsubState = subscribeDbState(listener);
    const unsubGroups = dbGroups.subscribe(listener);
    // 主进程连接池推送（连接建立/断开/服务端掉线）→ 同步本地镜像 → subscribeDbState 触发刷新
    const unsubPush = window.yolen.onDbConnectedChanged((ids) => {
      replaceConnectedIds(ids);
    });
    return () => {
      unsubConfig();
      unsubState();
      unsubGroups();
      unsubPush();
    };
  },
  NewDialog: NewConnectionModal,
  newLabel: '新建连接',
  // 侧栏头部只留「新建分组」：重连 / 新建 SQL 控制台都已在连接节点右键菜单里，
  // 头部每多一个按钮就多占一份宽度，窄侧栏下还得整体收成图标
  renderHeaderAction: () => <SidebarGroupAction groups={dbGroups} />,
  // 树形加载：连接 → （库 → ）表（在线时刷新并写缓存；未连接时复用缓存）
  loadChildren: async (item) => {
    // 连接节点
    const conn = loadConnection(item.id);
    if (conn) {
      const connected = isDbConnectedLocal(conn.id);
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
          hintItem(`hint|${conn.id}`, '数据库列表获取失败', list.error ?? '请检查连接后重试')
        ];
      }
      if (list.items.length === 0) {
        // 未连接且无缓存：给出原因；已连接但服务器上确实没有库：与表/Key 层一致，展开即为空
        if (!connected) return [hintItem(`hint|${conn.id}`, '连接未建立', '请先连接此数据库')];
        return [];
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
      // 未连接 → 自动连接（与双击表行为一致，ensureConnected 统一处理），连接成功后再加载表
      if (!isDbConnectedLocal(connId)) {
        const res = await ensureConnected(connId);
        if (!res.ok) {
          // 连接失败：展示具体原因（如密码错误 / 驱动未安装），不误导为「未连接」
          return [
            hintItem(`hint|${connId}|${database}`, '连接失败', res.error ?? '请检查连接配置后重试')
          ];
        }
      }
      return loadTablesOf(connId, dbName, isDbConnectedLocal(connId));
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
  // 连接条目图标：品牌 logo（MySQL 海豚 / PostgreSQL 大象）；分组 → 文件夹；库 → 数据库图标；
  // 表 → 表格图标；Redis 的「表」是 Key → 钥匙图标（与关系型的表格图标区分，一眼看出节点类型）
  renderItemIcon: (item) => {
    if (isGroupNodeId(item.id)) return <FolderIcon size={15} />;
    const conn = loadConnection(item.id);
    if (conn) return <DbBrandIcon kind={conn.kind} size={26} />;
    if (item.id.startsWith('table|')) {
      // id 格式 table|connId|database|schema|table，取连接判定类型族
      const kind = loadConnection(item.id.split('|')[1] ?? '')?.kind;
      if (kind && dbKindCapabilities(kind).family === 'redis') return <KeyIcon size={18} />;
      return <TableIcon size={20} />;
    }
    if (item.id.startsWith('schema|')) return <DatabaseIcon size={18} />;
    if (item.id.startsWith('db|')) return <DatabaseIcon size={20} />;
    return null;
  },
  // 右键菜单：分组 = 重命名/删除；连接节点 = 建库/移动分组/编辑/删除；库节点 = 建集合/建 Key/删除
  contextMenuItems: (item) => {
    // 分组节点（「未分组」返回 null，无操作）
    if (isGroupNodeId(item.id)) return groupMenuItems(item.id);
    // 连接节点
    const conn = loadConnection(item.id);
    if (conn) {
      const caps = dbKindCapabilities(conn.kind);
      const driverInstalled = isDbDriverInstalled(conn.kind);
      // 关系型连接：右键可直接新建 SQL 控制台（控制台固定服务该连接，不跨连接切换）
      const items: ContextMenuItem[] = [];
      if (caps.canSqlConsole) {
        items.push({
          label: caps.family === 'ts' ? '新建 Flux 控制台' : '新建 SQL 控制台',
          icon: <TerminalIcon size={14} />,
          onSelect: () => openSqlConsole(conn.id)
        });
      }
      items.push(
        // 刷新：与双击连接节点同一效果（重载子树并展开）。主流客户端的右键菜单第一项就干这个
        reloadNodeItem(item.id),
        // 重新连接：断开后重建会话（刷新只重载树、不动连接池，服务端重启后仍需它）
        {
          label: '重新连接',
          icon: <RefreshIcon size={14} />,
          onSelect: () => {
            void (async () => {
              const res = await reconnectConnection(conn);
              if (res.ok) {
                showToast(`已连接 ${conn.name}`);
                window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: conn.id }));
              } else {
                showToast(`连接失败：${res.error ?? conn.name}`, 'error');
              }
            })();
          }
        },
        // SQLite 文件即数据库，无需"新建数据库"操作（其余类型均可，redis/es 弹窗内各自提示）
        ...(caps.canCreateDatabase
          ? [
              {
                label: '新建数据库',
                icon: <DatabaseIcon size={14} />,
                kind: 'dialog' as const,
                dialogKey: 'create-db'
              }
            ]
          : []),
        // 驱动未安装时可从此处直接下载（已安装则置灰）
        {
          label: driverInstalled ? '驱动已就绪' : '下载驱动',
          icon: driverInstalled ? <CheckIcon size={14} /> : <DownloadIcon size={14} />,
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
                showToast(`驱动下载失败：${messageOf(e)}`, 'error');
              } finally {
                notifyDriverDownloadDone();
              }
            })();
          }
        },
        MOVE_TO_GROUP_MENU,
        { label: '属性', kind: 'dialog', icon: <PencilIcon size={14} /> },
        {
          label: '删除连接',
          icon: <TrashIcon size={14} />,
          danger: true,
          confirm: {
            title: '删除连接',
            message: `确定删除连接「${item.name}」？该连接配置将被移除，此操作不可撤销。`
          },
          onSelect: () => {
            // 断连成功后才删配置：断连失败时主进程仍持有活连接，删掉配置会让它无入口可关
            void (async () => {
              try {
                await window.yolen.disconnectDb(item.id);
                deleteConnection(item.id);
              } catch (e) {
                showToast(`断开连接失败：${messageOf(e)}，请重试删除`, 'error');
              }
            })();
          }
        }
      );
      return items;
    }
    // db 节点：按能力矩阵的节点语义分发（index=ES 索引 / db-number=Redis db 编号 / doc 库=集合容器 / 关系型库）
    if (item.id.startsWith('db|')) {
      const [, connId, name] = item.id.split('|');
      const c = connId ? loadConnection(connId) : undefined;
      if (!c || !name) return null;
      const caps = dbKindCapabilities(c.kind);
      const dbName = decodeIdPart(name);
      if (caps.nodeKind === 'index') {
        return [
          {
            label: `删除${caps.dbNodeName}`,
            icon: <TrashIcon size={14} />,
            danger: true,
            kind: 'dialog',
            dialogKey: 'delete-index'
          }
        ];
      }
      if (caps.nodeKind === 'db-number') {
        return [
          {
            label: `新建${caps.tableNodeName}`,
            icon: <KeyIcon size={14} />,
            kind: 'dialog',
            dialogKey: 'create-key'
          }
        ];
      }
      if (caps.family === 'doc') {
        return [
          {
            label: `新建${caps.tableNodeName}`,
            icon: <TableIcon size={14} />,
            kind: 'dialog',
            dialogKey: 'create-collection'
          }
        ];
      }
      // 时序库节点（InfluxDB Bucket）：Bucket/Measurement 由写入隐式创建，无建删语义，
      // 唯一入口是绑定该 Bucket 的 Flux 控制台（预填 from(bucket:) 骨架，省去手抄 bucket 名）
      if (caps.family === 'ts') {
        return [
          {
            label: '新建 Flux 控制台',
            icon: <TerminalIcon size={14} />,
            onSelect: () =>
              openSqlConsole(
                c.id,
                undefined,
                undefined,
                `from(bucket: ${fluxQuote(dbName)})\n  |> range(start: -1h)\n  |> limit(n: 100)`
              )
          }
        ];
      }
      // 关系型库节点：建表（PG/MSSQL 的表挂在 schema 下，db 节点不提供）/ 控制台 / 删库
      return [
        reloadNodeItem(item.id),
        ...(caps.canCreateTable && !caps.hasSchemas
          ? [
              {
                label: '新建表',
                icon: <TableIcon size={14} />,
                kind: 'dialog' as const,
                dialogKey: 'create-table'
              }
            ]
          : []),
        {
          label: '新建 SQL 控制台',
          icon: <TerminalIcon size={14} />,
          onSelect: () => openSqlConsole(c.id, dbName)
        },
        // SQLite 文件即库、Oracle schema 即用户（删库需 DBA 权限），均不提供删除数据库
        ...(caps.canDropDatabase
          ? [
              {
                label: `删除${caps.dbNodeName}`,
                icon: <TrashIcon size={14} />,
                danger: true,
                kind: 'dialog' as const,
                dialogKey: 'delete-db'
              }
            ]
          : [])
      ];
    }
    // schema 节点（PostgreSQL / SQL Server）：右键新建控制台 / 新建表（绑定该 schema）
    if (item.id.startsWith('schema|')) {
      const [, connId, database, schema] = item.id.split('|');
      const c = connId ? loadConnection(connId) : undefined;
      if (!c || !database || !schema) return null;
      if (!dbKindCapabilities(c.kind).hasSchemas) return null;
      return [
        // schema 节点没有异步子节点（表由所属库节点一次性下发），刷新必须打到库节点
        reloadNodeItem(dbNodeId(connId, decodeIdPart(database))),
        {
          label: '新建表',
          icon: <TableIcon size={14} />,
          kind: 'dialog',
          dialogKey: 'create-table'
        },
        {
          label: '新建 SQL 控制台',
          icon: <TerminalIcon size={14} />,
          onSelect: () => openSqlConsole(c.id, decodeIdPart(database), decodeIdPart(schema))
        }
      ];
    }
    // table 节点：按类型族分发（doc=集合 / redis=Key / 关系型=表）
    if (item.id.startsWith('table|')) {
      const parsed = parseTableTab(item.id);
      const c = parsed ? loadConnection(parsed.connId) : undefined;
      if (!c || !parsed) return null;
      const caps = dbKindCapabilities(c.kind);
      // 通用项（各类型族一致）：打开数据（等于双击）/ 复制对象名 —— 主流客户端右键菜单必备项
      const openAndCopy: ContextMenuItem[] = [
        {
          label: `打开${caps.tableNodeName}`,
          icon: <TableIcon size={14} />,
          onSelect: () =>
            window.dispatchEvent(new CustomEvent(LEAF_OPEN_EVENT, { detail: item.id }))
        },
        {
          label: `复制${caps.tableNodeName}名`,
          icon: <CopyIcon size={14} />,
          onSelect: () => void copyTextWithToast(parsed.table, `已复制${caps.tableNodeName}名`)
        }
      ];
      if (caps.family === 'doc') {
        return [
          ...openAndCopy,
          {
            label: `删除${caps.tableNodeName}`,
            icon: <TrashIcon size={14} />,
            danger: true,
            kind: 'dialog',
            dialogKey: 'delete-collection'
          }
        ];
      }
      if (caps.family === 'redis') {
        return [
          ...openAndCopy,
          {
            label: `删除${caps.tableNodeName}`,
            icon: <TrashIcon size={14} />,
            danger: true,
            kind: 'dialog',
            dialogKey: 'delete-key'
          }
        ];
      }
      // 关系型表节点（mssql 含视图，删除时按对象类型判定 DROP TABLE/VIEW；oracle 清空用 TRUNCATE TABLE）
      if (caps.family === 'relational') {
        return [
          ...openAndCopy,
          {
            label: '查看建表语句',
            icon: <CodeIcon size={14} />,
            kind: 'dialog',
            dialogKey: 'ddl'
          },
          {
            label: '清空表',
            icon: <TableIcon size={14} />,
            danger: true,
            kind: 'dialog',
            dialogKey: 'truncate-table'
          },
          {
            label: `删除${caps.tableNodeName}`,
            icon: <TrashIcon size={14} />,
            danger: true,
            kind: 'dialog',
            dialogKey: 'drop-table'
          }
        ];
      }
      // 时序表节点（InfluxDB Measurement）：无删改语义，入口为预填模板脚本的 Flux 控制台
      if (caps.family === 'ts') {
        return [
          ...openAndCopy,
          {
            label: '新建 Flux 控制台',
            icon: <TerminalIcon size={14} />,
            onSelect: () =>
              openSqlConsole(
                c.id,
                undefined,
                undefined,
                // 预填可运行的预览脚本（起点，用户可继续改）；构造纯函数已过白名单校验
                fluxMeasurementPreview(parsed.database, parsed.table, '-24h', 100)
              )
          }
        ];
      }
    }
    return null;
  },
  // 右键菜单 dialog 弹窗渲染（拆分至 renderDialogs.tsx，保持注册文件聚焦；
  // 懒加载组件挂起时静默等待，不闪空白弹窗）
  renderContextDialog: (item, onClose, dialogKey) => {
    // 分组相关（新建/重命名/删除分组、移动到分组）由共用组件处理
    if (dialogKey && GROUP_DIALOG_KEYS.has(dialogKey)) {
      return (
        <ConnectionGroupDialog
          groups={dbGroups}
          item={item}
          dialogKey={dialogKey}
          onClose={onClose}
        />
      );
    }
    return (
      <Suspense fallback={null}>
        <DbContextDialog item={item} onClose={onClose} dialogKey={dialogKey} />
      </Suspense>
    );
  },
  // 侧栏节点右侧操作按钮：连接节点 = 选库；有 schema 层级的库节点 = 选 schema（其余节点不显示）
  renderItemAction: (item) => {
    const conn = loadConnection(item.id);
    // 文件型数据库（SQLite）无需选库按钮
    if (conn && !dbKindMeta(conn.kind).fileBased) return <PickDbButton connId={item.id} />;
    if (item.id.startsWith('db|')) {
      const [, connId, database] = item.id.split('|');
      const c = connId ? loadConnection(connId) : undefined;
      if (c && dbKindCapabilities(c.kind).hasSchemas && database) {
        return <PickSchemaButton connId={connId} database={decodeIdPart(database)} />;
      }
    }
    return null;
  },
  // 双击：表 → 通知 App 打开标签页；ES 索引（db 层即索引）→ 同表；连接/库节点 → 自动连接并展开加载
  onDoubleClick: (item) => {
    void (async () => {
      try {
        // 索引型节点（ES）：db 层即索引，双击打开文档视图（id 用 table 格式，database=索引名）
        const conn = loadConnection(item.id);
        if (
          conn &&
          dbKindCapabilities(conn.kind).nodeKind === 'index' &&
          item.id.startsWith('db|')
        ) {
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
        if (!isDbConnectedLocal(connId)) {
          const res = await ensureConnected(connId);
          if (!res.ok) {
            // 连接失败必须可见：此前静默 return，用户只看到状态点不亮、找不到原因（如驱动未装/端口错误）
            showToast(`连接失败：${res.error ?? '请检查连接配置后重试'}`, 'error');
            return;
          }
        }
        // 连接节点：双击重载整棵子树（加载库列表并展开）。
        // 库节点（db|）不重载——否则已选中的库每次单击都会「收起→展开」闪动
        if (loadConnection(item.id)) {
          window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: item.id }));
        }
      } catch (e) {
        // 双击自动连接异常：提示用户（失败细节面板会展示）
        showToast(`连接异常：${messageOf(e)}`, 'error');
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
