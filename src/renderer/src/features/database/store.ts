import type { DbConnectionConfig, DbKind } from '@shared/types';
import { dbKindMeta } from '@shared/types';
import { CONNECTION_DELETED_EVENT } from '@/features/types';
import { persistLocal } from '@/utils/persist';
import { createConnectionStore, resolveSelectedConnection } from '@/utils/connectionStore';

/** 连接配置持久化键 */
const STORAGE_KEY = 'yolen.db.connections';
/** 库/表树缓存持久化键（未连接时复用，避免每次打开都要连库） */
const TREE_CACHE_KEY = 'yolen.db.treeCache';
/** 连接配置变更事件（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:db-connections-changed';
/** 运行时连接状态变更事件（当前连接 id 变化） */
const STATE_EVENT = 'yolen:db-state-changed';
/** 驱动安装状态变更事件（下载成功后触发，侧栏驱动区刷新） */
export const DRIVER_CHANGE_EVENT = 'yolen:db-drivers-changed';

/** 已安装驱动缓存（模块级：右键菜单「下载驱动」disabled 判断用；null = 尚未查询） */
let installedDbDrivers: Set<DbKind> | null = null;

/** 查询驱动安装状态（首次调用后缓存；下载成功经 DRIVER_CHANGE_EVENT 刷新） */
export async function refreshDbDriverStatus(): Promise<void> {
  try {
    const list = await window.yolen.listDbDrivers();
    installedDbDrivers = new Set(list);
  } catch {
    installedDbDrivers = new Set();
  }
}

/** 某类型驱动是否已安装（未查询时返回 false，保守禁用下载） */
export function isDbDriverInstalled(kind: DbKind): boolean {
  return installedDbDrivers?.has(kind) ?? false;
}

/** 通知驱动安装状态变化（下载成功后调用） */
export function notifyDriversChanged(): void {
  // 异步刷新缓存（新驱动已装），同时广播事件供侧栏驱动区刷新
  void refreshDbDriverStatus();
  window.dispatchEvent(new CustomEvent(DRIVER_CHANGE_EVENT));
}

/** 默认端口（由共享类型元数据派生） */
export const DEFAULT_PORTS: Record<DbKind, number> = {
  mssql: dbKindMeta('mssql').defaultPort,
  mysql: dbKindMeta('mysql').defaultPort,
  postgres: dbKindMeta('postgres').defaultPort,
  redis: dbKindMeta('redis').defaultPort,
  mongodb: dbKindMeta('mongodb').defaultPort,
  es: dbKindMeta('es').defaultPort
};

/** 连接配置读取规范化：旧版单值 database → databases 数组迁移 */
function normalizeConnections(list: DbConnectionConfig[]): DbConnectionConfig[] {
  return list.map((c) => {
    const legacy = c as DbConnectionConfig & { database?: string };
    if (!Array.isArray(c.databases) && typeof legacy.database === 'string') {
      return { ...c, databases: legacy.database ? [legacy.database] : [] };
    }
    return { ...c, databases: Array.isArray(c.databases) ? c.databases : [] };
  });
}

const store = createConnectionStore<DbConnectionConfig>({
  storageKey: STORAGE_KEY,
  changeEvent: CHANGE_EVENT,
  stateEvent: STATE_EVENT,
  normalize: normalizeConnections,
  onDeleted: (id) => {
    // 删除时同步清理树缓存 + 通知 App 清理指向该连接的表标签
    deleteTreeCache(id);
    window.dispatchEvent(new CustomEvent(CONNECTION_DELETED_EVENT, { detail: id }));
  }
});

/** 读取全部已保存连接 */
export function loadConnections(): DbConnectionConfig[] {
  return store.loadAll();
}

/** 按 id 读取连接配置 */
export function loadConnection(id: string): DbConnectionConfig | undefined {
  return store.loadById(id);
}

/** 从侧栏选中条目解析所属连接（连接节点自身，或 db/table/schema 节点的 connId 段） */
export function resolveSelectedConn(selectedId: string | null): DbConnectionConfig | undefined {
  return resolveSelectedConnection(selectedId, store.loadById);
}

/** 新增或更新连接配置（upsert） */
export function saveConnection(config: DbConnectionConfig): void {
  store.save(config);
}

/** 删除连接配置；若为当前连接则清除运行状态 */
export function deleteConnection(id: string): void {
  store.remove(id);
}

/* ================= 库/表树缓存（本地持久化，未连接时复用） ================= */

/** 单个连接的树缓存 */
export interface DbTreeCache {
  databases: string[];
  /** 库名 → 表名列表 */
  tables: Record<string, string[]>;
  /** 最近一次在线获取时间（ms） */
  cachedAt: number;
}

type TreeCacheMap = Record<string, DbTreeCache>;

function readTreeCacheMap(): TreeCacheMap {
  try {
    const raw = localStorage.getItem(TREE_CACHE_KEY);
    if (raw) return JSON.parse(raw) as TreeCacheMap;
  } catch {
    // 解析失败回退空缓存
  }
  return {};
}

function persistTreeCacheMap(map: TreeCacheMap): void {
  persistLocal(TREE_CACHE_KEY, JSON.stringify(map));
}

/** 读取某连接的树缓存；无缓存返回 null */
export function getTreeCache(connId: string): DbTreeCache | null {
  return readTreeCacheMap()[connId] ?? null;
}

/**
 * 更新某连接的树缓存（增量：只写该连接，不影响其他连接）。
 * 在线拉取成功后调用，下次未连接打开应用即可复用。
 */
export function saveTreeCache(
  connId: string,
  databases: string[],
  tables: Record<string, string[]>
): void {
  const map = readTreeCacheMap();
  map[connId] = { databases, tables, cachedAt: Date.now() };
  persistTreeCacheMap(map);
}

/** 删除某连接的树缓存（连接被删除时调用） */
export function deleteTreeCache(connId: string): void {
  const map = readTreeCacheMap();
  if (map[connId]) {
    delete map[connId];
    persistTreeCacheMap(map);
  }
}

/** 订阅连接配置变更，返回取消订阅函数 */
export function subscribeConnections(listener: () => void): () => void {
  return store.subscribeChanges(listener);
}

/** 生成连接 id */
export function createConnectionId(): string {
  return store.createId('db');
}

/** 创建空白连接配置（默认端口/用户名随类型元数据） */
export function createBlankConfig(
  kind: DbKind,
  init?: Partial<DbConnectionConfig>
): DbConnectionConfig {
  const meta = dbKindMeta(kind);
  return {
    id: createConnectionId(),
    name: '',
    kind,
    host: 'localhost',
    port: meta.defaultPort,
    user: meta.needsUser ? (kind === 'mysql' ? 'root' : kind === 'postgres' ? 'postgres' : '') : '',
    password: '',
    databases: [],
    ...init
  };
}

/** 当前已连接的配置 id */
export function getCurrentConnectionId(): string | null {
  return store.getCurrentId();
}

/** 设置/清除当前连接，并通知订阅者（侧栏状态点联动） */
export function setCurrentConnectionId(id: string | null): void {
  store.setCurrentId(id);
}

/** 订阅运行时连接状态变更 */
export function subscribeDbState(listener: () => void): () => void {
  return store.subscribeState(listener);
}

// ── SQL 执行历史（对齐 DataGrip 查询历史） ──

const SQL_HISTORY_KEY = 'yolen.sql.history';
const SQL_HISTORY_LIMIT = 50;

/** SQL 历史条目 */
export interface SqlHistoryEntry {
  id: string;
  /** 执行时所属连接 id（点击回填后可重跑） */
  connId: string;
  connName: string;
  sql: string;
  time: number;
}

/** 读取执行历史（最新在前） */
export function loadSqlHistory(): SqlHistoryEntry[] {
  try {
    const raw = localStorage.getItem(SQL_HISTORY_KEY);
    if (raw) return JSON.parse(raw) as SqlHistoryEntry[];
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

/** 记录一条执行历史（去重相邻 + 截断到最近 50 条） */
export function saveSqlHistory(connId: string, connName: string, sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) return;
  try {
    const history = loadSqlHistory();
    const deduped = history.filter((h) => !(h.connId === connId && h.sql === trimmed));
    deduped.unshift({ id: crypto.randomUUID(), connId, connName, sql: trimmed, time: Date.now() });
    // 走统一双写通道（跨 origin 备份，换端口/打包后不丢）
    persistLocal(SQL_HISTORY_KEY, JSON.stringify(deduped.slice(0, SQL_HISTORY_LIMIT)));
  } catch {
    // 持久化失败不阻断
  }
}
