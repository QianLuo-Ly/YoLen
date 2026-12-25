import type { ApiItemKind, ApiRequestItem, EnvVar } from '@shared/types';
import { onStoreSynced, persistLocal } from '@/utils/persist';
import { isSecureReady, secureGet, secureRemove, secureSet } from '@/utils/secureStore';
import { upsertItem } from '@/utils/list';

/** 请求列表持久化键 */
const STORAGE_KEY = 'yolen.api.requests';
/** 请求列表变更事件名（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:api-requests-changed';
/** 环境变量持久化键 */
const ENV_STORAGE_KEY = 'yolen.api.env';
/** 环境变量变更事件名 */
const ENV_CHANGE_EVENT = 'yolen:api-env-changed';
/** 请求历史持久化键 */
const HISTORY_STORAGE_KEY = 'yolen.api.history';
/** 历史最大保留条数 */
const MAX_HISTORY = 50;
/** 集合持久化键 */
const COLLECTION_STORAGE_KEY = 'yolen.api.collections';

// 内存缓存：避免侧栏每次渲染重复 JSON.parse 同一列表（写入时同步维护）
let requestCache: ApiRequestItem[] | null = null;
let envCache: ApiEnvironment[] | null = null;
let collectionCache: ApiCollection[] | null = null;

// 后台同步完成（首帧后磁盘数据恢复 + 敏感数据解密）：失效内存缓存并广播刷新，
// 保证恢复的请求/环境/集合立即出现在侧栏（防空列表被首次读取缓存永久挡住）
onStoreSynced(() => {
  requestCache = null;
  envCache = null;
  collectionCache = null;
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  window.dispatchEvent(new CustomEvent(ENV_CHANGE_EVENT));
});

/** 兼容旧数据并校验形状：无 kind 字段的条目视为 http；结构损坏的条目丢弃（防渲染异常） */
function normalize(item: unknown): ApiRequestItem | null {
  if (!item || typeof item !== 'object') return null;
  const it = item as Partial<ApiRequestItem>;
  if (typeof it.id !== 'string' || typeof it.name !== 'string' || typeof it.url !== 'string') {
    return null;
  }
  return it.kind ? (it as ApiRequestItem) : { ...(it as ApiRequestItem), kind: 'http' };
}

/**
 * 形状补全：请求条目可能来自导入文件 / 旧版本数据，缺字段（headers/params/body/auth 等）
 * 会在渲染时崩溃（如 headers.filter）。保存前统一补默认值，保证任何入口的数据都结构完整。
 * 仅补缺失字段，不覆盖已有值；集合等可选字段缺省即 undefined。
 * 旧版本已移除的字段（favorite）在此丢弃，避免随保存/导入反复回写。
 */
export function withRequestDefaults(request: ApiRequestItem): ApiRequestItem {
  const rest: ApiRequestItem & { favorite?: boolean } = { ...request };
  // 旧版本已移除的收藏字段：在此丢弃，避免随保存 / 导入文件反复回写
  delete rest.favorite;
  return {
    ...rest,
    method: rest.method ?? 'GET',
    params: Array.isArray(rest.params) ? rest.params : [],
    headers: Array.isArray(rest.headers) ? rest.headers : [],
    body:
      rest.body && typeof rest.body === 'object' && rest.body.type
        ? rest.body
        : { type: 'none', content: '' },
    auth: rest.auth && rest.auth.type ? rest.auth : { type: 'none' },
    tests: Array.isArray(rest.tests) ? rest.tests : []
  };
}

function readAll(): ApiRequestItem[] {
  if (requestCache) return requestCache;
  // 敏感数据解密未完成：返回空但不缓存（后台解密完成后经 STORE_SYNCED_EVENT 刷新，防空列表被永久缓存）
  if (!isSecureReady()) return [];
  try {
    const raw = secureGet(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown[];
      requestCache = parsed
        .map(normalize)
        .filter((x): x is ApiRequestItem => x !== null)
        // 读取即补全形状：兼容导入文件 / 旧版本缺字段数据，防渲染崩溃
        .map(withRequestDefaults);
      return requestCache;
    }
  } catch {
    // 解析失败回退空列表
  }
  requestCache = [];
  return requestCache;
}

/**
 * 单个请求体的持久化长度上限（字符）。localStorage 单源配额有限（~5MB），
 * 10MB 级 body 合法但整体序列化必然 QuotaExceeded——写入前截断并标记，
 * 内存缓存保留完整内容（当前会话不受影响）。
 */
const MAX_PERSIST_BODY_CHARS = 256 * 1024;

function clampForPersist(request: ApiRequestItem): ApiRequestItem {
  const { content } = request.body;
  if (request.body.type !== 'none' && content && content.length > MAX_PERSIST_BODY_CHARS) {
    return {
      ...request,
      body: {
        ...request.body,
        content: `${content.slice(0, MAX_PERSIST_BODY_CHARS)}\n\n[内容超出 ${MAX_PERSIST_BODY_CHARS / 1024}KB，持久化时已截断；完整内容仅保留在当前会话]`
      }
    };
  }
  return request;
}

function persist(requests: ApiRequestItem[]): void {
  // 敏感数据（含 Authorization 头 / 认证配置）加密存储
  requestCache = requests;
  secureSet(STORAGE_KEY, JSON.stringify(requests.map(clampForPersist)));
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 读取全部已保存请求（返回拷贝，避免调用方改坏内部缓存数组） */
export function loadRequests(): ApiRequestItem[] {
  return [...readAll()];
}

/** 按 id 读取单个请求 */
export function loadRequest(id: string): ApiRequestItem | undefined {
  return readAll().find((r) => r.id === id);
}

/** 新增或更新请求（upsert），完成后通知订阅者；保存前补全形状（防缺字段数据入库） */
export function saveRequest(request: ApiRequestItem): void {
  persist(upsertItem(readAll(), withRequestDefaults(request)));
}

/**
 * 局部更新：以 store 中的最新值为基准合并 patch 后再写，多个字段各自的防抖定时器
 * 不会用渲染时的陈旧快照互相覆盖。
 * @param id 请求 id（不存在时不写入，id 不被 patch 覆盖）
 * @param patch 待合并的字段（浅合并）
 * @returns 是否更新了已存在的请求
 */
export function updateRequest(id: string, patch: Partial<ApiRequestItem>): boolean {
  const current = loadRequest(id);
  if (!current) return false;
  saveRequest({ ...current, ...patch, id });
  return true;
}

/**
 * 批量新增请求（一次持久化）。
 * 用于 OpenAPI 批量导入：逐条 saveRequest 会触发 N 次加密 + 写盘 + 事件广播（写放大），
 * 故合并为一次读-改-写。
 */
export function saveRequests(requests: ApiRequestItem[]): void {
  if (requests.length === 0) return;
  let list = readAll();
  for (const request of requests) list = upsertItem(list, withRequestDefaults(request));
  persist(list);
}

/** 删除请求，完成后通知订阅者 */
export function deleteRequest(id: string): void {
  persist(readAll().filter((r) => r.id !== id));
}

/* ===== 环境变量（多环境） ===== */

/** 环境：环境变量集合（dev / prod / 自定义） */
export interface ApiEnvironment {
  id: string;
  name: string;
  vars: EnvVar[];
}

/** 默认环境 id（旧版单环境数据迁移用） */
const DEFAULT_ENV_ID = 'env_default';
/** 环境列表持久化键 */
const ENVS_STORAGE_KEY = 'yolen.api.environments';
/** 当前激活环境 id 持久化键 */
const ACTIVE_ENV_KEY = 'yolen.api.active-env';

function readEnvironments(): ApiEnvironment[] {
  if (envCache) return envCache;
  // 同 readAll：解密未完成时不缓存空列表，等待 STORE_SYNCED_EVENT 刷新
  if (!isSecureReady()) return [];
  try {
    const raw = secureGet(ENVS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ApiEnvironment[];
      envCache = parsed.filter(
        (e) => e && typeof e.id === 'string' && typeof e.name === 'string' && Array.isArray(e.vars)
      );
      return envCache;
    }
  } catch {
    // 解析失败回退空列表
  }
  envCache = [];
  return envCache;
}

function persistEnvironments(envs: ApiEnvironment[]): void {
  // 环境变量可能含密钥 / Token，加密存储
  envCache = envs;
  secureSet(ENVS_STORAGE_KEY, JSON.stringify(envs));
  window.dispatchEvent(new CustomEvent(ENV_CHANGE_EVENT));
}

/** 迁移旧版单环境数据（yolen.api.env）→ 默认环境；新数据存在时跳过 */
function migrateLegacyEnv(): void {
  if (secureGet(ENVS_STORAGE_KEY)) return;
  let legacy: EnvVar[] = [];
  try {
    const raw = secureGet(ENV_STORAGE_KEY);
    if (raw) {
      legacy = (JSON.parse(raw) as EnvVar[]).filter(
        (v) => typeof v.key === 'string' && typeof v.value === 'string'
      );
    }
  } catch {
    // 旧数据损坏则忽略
  }
  if (legacy.length > 0) {
    persistEnvironments([{ id: DEFAULT_ENV_ID, name: '默认', vars: legacy }]);
    persistLocal(ACTIVE_ENV_KEY, DEFAULT_ENV_ID);
    secureRemove(ENV_STORAGE_KEY);
  }
}

/** 读取全部环境（首次调用时迁移旧数据） */
export function loadEnvironments(): ApiEnvironment[] {
  migrateLegacyEnv();
  return readEnvironments();
}

/** 当前激活环境 id（无环境时回退默认 id，但可能不存在对应环境） */
export function getActiveEnvironmentId(): string {
  const envs = readEnvironments();
  const saved = localStorage.getItem(ACTIVE_ENV_KEY);
  if (saved && envs.some((e) => e.id === saved)) return saved;
  return envs[0]?.id ?? DEFAULT_ENV_ID;
}

/** 当前激活环境（无环境时返回 undefined） */
export function getActiveEnvironment(): ApiEnvironment | undefined {
  const envs = readEnvironments();
  return envs.find((e) => e.id === getActiveEnvironmentId());
}

/** 切换激活环境，完成后通知订阅者 */
export function setActiveEnvironment(id: string): void {
  persistLocal(ACTIVE_ENV_KEY, id);
  window.dispatchEvent(new CustomEvent(ENV_CHANGE_EVENT));
}

/** 新建环境并切换为激活 */
export function createEnvironment(name: string): ApiEnvironment {
  const env: ApiEnvironment = { id: `env_${crypto.randomUUID()}`, name, vars: [] };
  persistEnvironments([...readEnvironments(), env]);
  setActiveEnvironment(env.id);
  return env;
}

/** 新增或更新环境（upsert），完成后通知订阅者 */
export function saveEnvironment(env: ApiEnvironment): void {
  persistEnvironments(upsertItem(readEnvironments(), env));
}

/** 删除环境；若删除的是激活环境，则激活剩余第一个 */
export function deleteEnvironment(id: string): void {
  const envs = readEnvironments().filter((e) => e.id !== id);
  persistEnvironments(envs);
  if (getActiveEnvironmentId() === id) {
    persistLocal(ACTIVE_ENV_KEY, envs[0]?.id ?? '');
  }
}

/** 读取当前激活环境的环境变量（旧调用方兼容：语义为「当前环境」） */
export function loadEnvVars(): EnvVar[] {
  return getActiveEnvironment()?.vars ?? [];
}

/** 保存到当前激活环境（旧调用方兼容） */
export function saveEnvVars(vars: EnvVar[]): void {
  const env = getActiveEnvironment();
  if (!env) {
    const created = createEnvironment('默认');
    saveEnvironment({ ...created, vars: vars.filter((v) => v.key.trim() !== '') });
    return;
  }
  saveEnvironment({ ...env, vars: vars.filter((v) => v.key.trim() !== '') });
}

/** 订阅环境变量变更，返回取消订阅函数 */
export function subscribeEnvVars(listener: () => void): () => void {
  window.addEventListener(ENV_CHANGE_EVENT, listener);
  return () => window.removeEventListener(ENV_CHANGE_EVENT, listener);
}

/**
 * 将文本中的 {{key}} 占位符替换为环境变量值；未定义的占位符原样保留。
 * 用于发送前替换 URL / Headers / Body。
 */
export function resolveEnvText(text: string, vars: EnvVar[] = loadEnvVars()): string {
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) => {
    const found = vars.find((v) => v.key === key);
    return found ? found.value : match;
  });
}

/** 订阅请求列表变更，返回取消订阅函数 */
export function subscribeRequests(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

/** 生成新请求 id */
export function createRequestId(): string {
  return `req_${crypto.randomUUID()}`;
}

/** 创建空白请求（新请求默认值）；kind 支持 http / websocket */
export function createBlankRequest(
  kind: ApiItemKind = 'http',
  init?: Partial<ApiRequestItem>
): ApiRequestItem {
  return {
    id: createRequestId(),
    name: '未命名请求',
    kind,
    method: 'GET',
    url: '',
    params: [],
    headers: [],
    body: { type: 'none', content: '' },
    auth: { type: 'none' },
    ...init
  };
}

/* ===== 请求历史 ===== */

/** 历史条目：发送时间 + 请求快照 + 发送是否成功（失败重试不受 5 秒去重窗口限制） */
export interface ApiHistoryItem {
  id: string;
  time: number;
  request: ApiRequestItem;
  /** 发送是否成功；旧数据无此字段时按成功处理（兼容历史持久化） */
  ok?: boolean;
}

function readHistory(): ApiHistoryItem[] {
  try {
    const raw = secureGet(HISTORY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ApiHistoryItem[];
      return parsed.filter((h) => h && typeof h.id === 'string' && h.request);
    }
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persistHistory(history: ApiHistoryItem[]): void {
  // 历史含请求快照（可能带认证信息），加密存储；超大 body 同样截断（配额有限）
  secureSet(
    HISTORY_STORAGE_KEY,
    JSON.stringify(history.map((h) => ({ ...h, request: clampForPersist(h.request) })))
  );
}

/** 读取请求历史（最新在前） */
export function loadHistory(): ApiHistoryItem[] {
  return readHistory();
}

/**
 * 记录一次已发送的请求快照（最新在前，超上限截断）。
 * 去重仅对成功响应生效：与最近一条成功且 method+url+body 相同的记录在 5 秒内视为重复发送，
 * 不重复记录；失败后的快速重试（如网络抖动重发）必须产生新历史，便于一键恢复重试。
 */
export function addHistory(request: ApiRequestItem, ok = true): void {
  const history = readHistory();
  const key = JSON.stringify([request.method, request.url, request.body.content]);
  const last = history[0];
  // 仅在「本次成功 + 上一条成功 + 5 秒窗口内」才去重；上一条为失败或本次失败均直接记录
  if (ok && last && last.ok !== false && last.time > Date.now() - 5000) {
    const lastKey = JSON.stringify([
      last.request.method,
      last.request.url,
      last.request.body.content
    ]);
    if (lastKey === key) return;
  }
  history.unshift({ id: `hist_${crypto.randomUUID()}`, time: Date.now(), request, ok });
  persistHistory(history.slice(0, MAX_HISTORY));
}

/** 删除单条历史记录 */
export function deleteHistory(id: string): void {
  persistHistory(readHistory().filter((h) => h.id !== id));
}

/** 清空全部历史 */
export function clearHistory(): void {
  persistHistory([]);
}

/* ===== 集合 / 分组 ===== */

/** 请求集合（侧栏分组容器） */
export interface ApiCollection {
  id: string;
  name: string;
}

/** 未分组集合的固定 id（侧栏分组展示用） */
export const UNGROUPED_ID = '__ungrouped__';

function readCollections(): ApiCollection[] {
  if (collectionCache) return collectionCache;
  try {
    const raw = localStorage.getItem(COLLECTION_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ApiCollection[];
      collectionCache = parsed.filter(
        (c) => c && typeof c.id === 'string' && typeof c.name === 'string'
      );
      return collectionCache;
    }
  } catch {
    // 解析失败回退空列表
  }
  collectionCache = [];
  return collectionCache;
}

function persistCollections(collections: ApiCollection[]): void {
  collectionCache = collections;
  persistLocal(COLLECTION_STORAGE_KEY, JSON.stringify(collections));
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 读取全部集合 */
export function loadCollections(): ApiCollection[] {
  return readCollections();
}

/** 新增或更新集合（upsert），完成后通知侧栏刷新 */
export function saveCollection(collection: ApiCollection): void {
  persistCollections(upsertItem(readCollections(), collection));
}

/** 删除集合；其下请求移回未分组（collectionId 置空） */
export function deleteCollection(id: string): void {
  persistCollections(readCollections().filter((c) => c.id !== id));
  const requests = readAll();
  let changed = false;
  for (const r of requests) {
    if (r.collectionId === id) {
      r.collectionId = undefined;
      changed = true;
    }
  }
  if (changed) persist(requests);
}

/** 创建新集合 id */
export function createCollectionId(): string {
  return `col_${crypto.randomUUID()}`;
}

/** 把请求移入指定集合（null = 未分组），完成后通知侧栏刷新 */
export function moveToCollection(requestId: string, collectionId: string | null): void {
  const requests = readAll();
  const req = requests.find((r) => r.id === requestId);
  if (!req) return;
  req.collectionId = collectionId ?? undefined;
  persist(requests);
}
