import { dbKindMeta, isMysqlFamily, type DbConnectionConfig, type DbKind } from '@shared/types';
import { CONNECTION_DELETED_EVENT } from '@/features/types';
import { persistLocal, removePersistedByPrefix } from '@/utils/persist';
import { createConnectionStore, resolveSelectedConnection } from '@/utils/connectionStore';
import { createConnectionGroupStore } from '@/utils/connectionGroups';
import { messageOf } from '@shared/utils';

/** 连接配置持久化键 */
const STORAGE_KEY = 'yolen.db.connections';
/** 库/表树缓存持久化键（未连接时复用，避免每次打开都要连库） */
const TREE_CACHE_KEY = 'yolen.db.treeCache';
/** 连接配置变更事件（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:db-connections-changed';
/** 运行时连接池变更事件（连接建立/断开/掉线 → 侧栏状态点刷新；detail = 变化的连接 id） */
const STATE_EVENT = 'yolen:db-state-changed';
/** 驱动安装状态变更事件（下载成功后触发，侧栏驱动区刷新） */
export const DRIVER_CHANGE_EVENT = 'yolen:db-drivers-changed';

/** 已安装驱动缓存（模块级：右键菜单「下载驱动」disabled 判断用；null = 尚未查询） */
let installedDbDrivers: Set<DbKind> | null = null;

/** 已建立连接的 id 集合（主进程连接池镜像：允许多个连接同时在线，状态点不互斥） */
let connectedIds = new Set<string>();

/** 某连接是否已建立（侧栏状态点 / 树缓存「在线」判断的单一来源） */
export function isDbConnectedLocal(id: string): boolean {
  return connectedIds.has(id);
}

/** 登记连接成功（connectDb ok 后立即调用，消除推送到达前的竞态；等幂） */
export function markConnected(id: string): void {
  if (connectedIds.has(id)) return;
  connectedIds = new Set(connectedIds).add(id);
  window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: id }));
}

/** 移除连接登记（disconnectDb 后调用；等幂） */
export function markDisconnected(id: string): void {
  if (!connectedIds.has(id)) return;
  const next = new Set(connectedIds);
  next.delete(id);
  connectedIds = next;
  window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: id }));
}

/** 自动连接结果（error 供调用方展示，如「驱动未安装」判定） */
export interface EnsureConnectedResult {
  ok: boolean;
  /** 连接失败原因（配置缺失 / connectDb 返回错误 / 异常） */
  error?: string;
}

/**
 * 确保连接已建立：未连接则自动连接（isDbConnectedLocal → connectDb → markConnected 三连统一入口，
 * 消除各视图/弹窗重复样板）。返回是否成功及失败原因；失败不抛出，由调用方展示 error。
 */
export async function ensureConnected(connId: string): Promise<EnsureConnectedResult> {
  if (isDbConnectedLocal(connId)) return { ok: true };
  const config = loadConnection(connId);
  if (!config) return { ok: false, error: '连接配置不存在' };
  try {
    const res = await window.yolen.connectDb(config);
    if (!res.ok) return { ok: false, error: res.error ?? '连接失败' };
    markConnected(connId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: messageOf(e) };
  }
}

/**
 * 强制重连：先断开再建立（与「刷新」不同——刷新只重载树，不动连接池）。
 * 用于连接陈旧 / 服务端重启后无响应，需要重建会话的场景。失败不抛出，由调用方展示 error。
 * @param conn 目标连接配置（侧栏右键菜单持有的是配置对象，不再回查 store）
 * @returns 是否连上；失败时带原因
 */
export async function reconnectConnection(
  conn: DbConnectionConfig
): Promise<EnsureConnectedResult> {
  try {
    await window.yolen.disconnectDb(conn.id);
    markDisconnected(conn.id);
    const res = await window.yolen.connectDb(conn);
    if (!res.ok) return { ok: false, error: res.error ?? '连接失败' };
    markConnected(conn.id);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: messageOf(e) };
  }
}

/**
 * 用主进程推送/拉取的连接池整体替换本地镜像（有差异才广播）。
 * 按差异逐个派发事件（detail = 变化的 id），供视图组件定向响应「本连接连上/断开」。
 */
export function replaceConnectedIds(ids: string[]): void {
  const next = new Set(ids);
  const changed = new Set<string>();
  for (const id of next) {
    if (!connectedIds.has(id)) changed.add(id);
  }
  for (const id of connectedIds) {
    if (!next.has(id)) changed.add(id);
  }
  if (changed.size === 0) return;
  connectedIds = next;
  for (const id of changed) {
    window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: id }));
  }
}

/** 启动/模块挂载时从主进程拉取已建立连接（渲染层 HMR 重载后补齐状态） */
export async function refreshConnectedIds(): Promise<void> {
  try {
    replaceConnectedIds(await window.yolen.listDbConnected());
  } catch {
    // 拉取失败保持现状
  }
}

/** 订阅运行时连接池变更（listener 收到变化的连接 id），返回取消订阅函数 */
export function subscribeDbState(listener: (id: string) => void): () => void {
  const handler = (e: Event) => {
    listener((e as CustomEvent<string>).detail ?? '');
  };
  window.addEventListener(STATE_EVENT, handler);
  return () => window.removeEventListener(STATE_EVENT, handler);
}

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
  mariadb: dbKindMeta('mariadb').defaultPort,
  doris: dbKindMeta('doris').defaultPort,
  tidb: dbKindMeta('tidb').defaultPort,
  oceanbase: dbKindMeta('oceanbase').defaultPort,
  postgres: dbKindMeta('postgres').defaultPort,
  oracle: dbKindMeta('oracle').defaultPort,
  dm: dbKindMeta('dm').defaultPort,
  redis: dbKindMeta('redis').defaultPort,
  mongodb: dbKindMeta('mongodb').defaultPort,
  es: dbKindMeta('es').defaultPort,
  clickhouse: dbKindMeta('clickhouse').defaultPort,
  influxdb: dbKindMeta('influxdb').defaultPort,
  sqlite: dbKindMeta('sqlite').defaultPort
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
    // 删除时同步清理树缓存 + 移除在线标记 + 通知 App 清理指向该连接的表标签
    // （disconnectDb 是异步的，本地先熄灭状态点，主进程推送随后也会覆盖）
    markDisconnected(id);
    deleteTreeCache(id);
    // 清理该连接的列宽/列序记忆（useTableColumns 按 widthKey 持久化，删连接后成孤儿数据）：
    // 表视图 widthKey = <connId>|…，Redis 视图 = redis|<connId>|…，控制台 = console|<connId>|…，
    // Measurement（时序）视图 = measurement|<connId>|…
    for (const prefix of [
      `yolen.db.colwidths.${id}|`,
      `yolen.db.colorder.${id}|`,
      `yolen.db.colwidths.console|${id}|`,
      `yolen.db.colorder.console|${id}|`,
      `yolen.db.colwidths.redis|${id}|`,
      `yolen.db.colorder.redis|${id}|`,
      `yolen.db.colwidths.measurement|${id}|`,
      `yolen.db.colorder.measurement|${id}|`
    ]) {
      removePersistedByPrefix(prefix);
    }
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

/** 树缓存有效期（ms，24h）：未连接时仅复用有效期内缓存，过期视为无缓存，
 * 避免展示过期的库/表误导用户（连接后自动刷新） */
export const TREE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** 单个连接的树缓存 */
export interface DbTreeCache {
  databases: string[];
  /** 库名 → 表名列表 */
  tables: Record<string, string[]>;
  /** 最近一次在线获取时间（ms），供 TTL 过期判断（isTreeCacheFresh） */
  cachedAt: number;
}

type TreeCacheMap = Record<string, DbTreeCache>;

/** 树缓存是否在有效期内（无缓存 / 过期返回 false） */
export function isTreeCacheFresh(cache: DbTreeCache | null): boolean {
  return cache !== null && Date.now() - cache.cachedAt < TREE_CACHE_TTL_MS;
}

// 内存缓存：树展开多次读同一 map，避免每次操作都 localStorage + JSON.parse（写入时同步维护）
let treeCacheMemory: TreeCacheMap | null = null;

function readTreeCacheMap(): TreeCacheMap {
  if (treeCacheMemory) return treeCacheMemory;
  try {
    const raw = localStorage.getItem(TREE_CACHE_KEY);
    treeCacheMemory = raw ? (JSON.parse(raw) as TreeCacheMap) : {};
  } catch {
    // 解析失败回退空缓存
    treeCacheMemory = {};
  }
  return treeCacheMemory;
}

function persistTreeCacheMap(map: TreeCacheMap): void {
  treeCacheMemory = map;
  persistLocal(TREE_CACHE_KEY, JSON.stringify(map));
}

/** 读取某连接的树缓存；无缓存返回 null */
export function getTreeCache(connId: string): DbTreeCache | null {
  return readTreeCacheMap()[connId] ?? null;
}

/**
 * 更新某连接的树缓存（增量：只写该连接，不影响其他连接）。
 * 在线拉取成功后调用，下次未连接打开应用即可复用（24h 内）。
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
    host: meta.fileBased ? '' : 'localhost',
    port: meta.defaultPort,
    user: meta.needsUser
      ? isMysqlFamily(kind)
        ? 'root'
        : kind === 'postgres'
          ? 'postgres'
          : kind === 'oracle'
            ? 'system'
            : kind === 'clickhouse'
              ? 'default'
              : ''
      : '',
    password: '',
    databases: [],
    filePath: meta.fileBased ? '' : undefined,
    // SSH 隧道默认不使用（空 = 直连；文件型数据库无隧道概念）
    sshConnId: undefined,
    ...init
  };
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

/* ================= 侧栏分组（连接按分组展示；未设置 groupId = 未分组） ================= */

/** 数据库连接的分组 store（侧栏构建、右键弹窗与配置迁移共用） */
export const dbGroups = createConnectionGroupStore<DbConnectionConfig>({
  storageKey: 'yolen.db.groups',
  changeEvent: 'yolen:db-groups-changed',
  connections: { loadAll: loadConnections, save: saveConnection }
});
