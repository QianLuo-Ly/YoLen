import type { DbConnectionConfig, DbKind } from '@shared/types';
import { dbKindMeta } from '@shared/types';
import { persistLocal } from '@/utils/persist';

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

/** 通知驱动安装状态变化（下载成功后调用） */
export function notifyDriversChanged(): void {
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

/** 运行时：当前已连接的配置 id（内存态，应用重启后需重连） */
let currentConnectionId: string | null = null;

function readAll(): DbConnectionConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const list = JSON.parse(raw) as DbConnectionConfig[];
      // 旧版配置迁移：单值 database → databases 数组
      return list.map((c) => {
        const legacy = c as DbConnectionConfig & { database?: string };
        if (!Array.isArray(c.databases) && typeof legacy.database === 'string') {
          return { ...c, databases: legacy.database ? [legacy.database] : [] };
        }
        return { ...c, databases: Array.isArray(c.databases) ? c.databases : [] };
      });
    }
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persist(configs: DbConnectionConfig[]): void {
  persistLocal(STORAGE_KEY, JSON.stringify(configs));
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 读取全部已保存连接 */
export function loadConnections(): DbConnectionConfig[] {
  return readAll();
}

/** 按 id 读取连接配置 */
export function loadConnection(id: string): DbConnectionConfig | undefined {
  return readAll().find((c) => c.id === id);
}

/** 从侧栏选中条目解析所属连接（连接节点自身，或 db/table/schema 节点的 connId 段） */
export function resolveSelectedConn(selectedId: string | null): DbConnectionConfig | undefined {
  if (!selectedId) return undefined;
  const connId = loadConnection(selectedId) ? selectedId : (selectedId.split('|')[1] ?? null);
  return connId ? loadConnection(connId) : undefined;
}

/** 新增或更新连接配置（upsert） */
export function saveConnection(config: DbConnectionConfig): void {
  const configs = readAll();
  const index = configs.findIndex((c) => c.id === config.id);
  if (index >= 0) {
    configs[index] = config;
  } else {
    configs.push(config);
  }
  persist(configs);
}

/** 删除连接配置；若为当前连接则清除运行状态 */
export function deleteConnection(id: string): void {
  persist(readAll().filter((c) => c.id !== id));
  deleteTreeCache(id);
  if (currentConnectionId === id) {
    setCurrentConnectionId(null);
  }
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
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

/** 生成连接 id */
export function createConnectionId(): string {
  return `db_${crypto.randomUUID()}`;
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
  return currentConnectionId;
}

/** 设置/清除当前连接，并通知订阅者（侧栏状态点联动） */
export function setCurrentConnectionId(id: string | null): void {
  currentConnectionId = id;
  window.dispatchEvent(new CustomEvent(STATE_EVENT));
}

/** 订阅运行时连接状态变更 */
export function subscribeDbState(listener: () => void): () => void {
  window.addEventListener(STATE_EVENT, listener);
  return () => window.removeEventListener(STATE_EVENT, listener);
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
    localStorage.setItem(SQL_HISTORY_KEY, JSON.stringify(deduped.slice(0, SQL_HISTORY_LIMIT)));
  } catch {
    // 持久化失败不阻断
  }
}
