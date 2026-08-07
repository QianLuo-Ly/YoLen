import type { ApiItemKind, ApiRequestItem, EnvVar } from '@shared/types';
import { persistLocal } from '@/utils/persist';
import { secureGet, secureRemove, secureSet } from '@/utils/secureStore';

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

/** 兼容旧数据：无 kind 字段的条目视为 http */
function normalize(item: ApiRequestItem): ApiRequestItem {
  return item.kind ? item : { ...item, kind: 'http' };
}

function readAll(): ApiRequestItem[] {
  try {
    const raw = secureGet(STORAGE_KEY);
    if (raw) return (JSON.parse(raw) as ApiRequestItem[]).map(normalize);
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persist(requests: ApiRequestItem[]): void {
  // 敏感数据（含 Authorization 头 / 认证配置）加密存储
  secureSet(STORAGE_KEY, JSON.stringify(requests));
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 读取全部已保存请求 */
export function loadRequests(): ApiRequestItem[] {
  return readAll();
}

/** 按 id 读取单个请求 */
export function loadRequest(id: string): ApiRequestItem | undefined {
  return readAll().find((r) => r.id === id);
}

/** 新增或更新请求（upsert），完成后通知订阅者 */
export function saveRequest(request: ApiRequestItem): void {
  const requests = readAll();
  const index = requests.findIndex((r) => r.id === request.id);
  if (index >= 0) {
    requests[index] = request;
  } else {
    requests.push(request);
  }
  persist(requests);
}

/** 删除请求，完成后通知订阅者 */
export function deleteRequest(id: string): void {
  persist(readAll().filter((r) => r.id !== id));
}

/** 切换请求收藏状态（收藏的请求在侧栏置顶显示） */
export function toggleFavorite(id: string): void {
  const requests = readAll();
  const req = requests.find((r) => r.id === id);
  if (!req) return;
  req.favorite = !req.favorite;
  persist(requests);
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
  try {
    const raw = secureGet(ENVS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ApiEnvironment[];
      return parsed.filter(
        (e) =>
          e &&
          typeof e.id === 'string' &&
          typeof e.name === 'string' &&
          Array.isArray(e.vars)
      );
    }
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persistEnvironments(envs: ApiEnvironment[]): void {
  // 环境变量可能含密钥 / Token，加密存储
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
    localStorage.setItem(ACTIVE_ENV_KEY, DEFAULT_ENV_ID);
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
  localStorage.setItem(ACTIVE_ENV_KEY, id);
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
  const envs = readEnvironments();
  const index = envs.findIndex((e) => e.id === env.id);
  if (index >= 0) {
    envs[index] = env;
  } else {
    envs.push(env);
  }
  persistEnvironments(envs);
}

/** 删除环境；若删除的是激活环境，则激活剩余第一个 */
export function deleteEnvironment(id: string): void {
  const envs = readEnvironments().filter((e) => e.id !== id);
  persistEnvironments(envs);
  if (getActiveEnvironmentId() === id) {
    localStorage.setItem(ACTIVE_ENV_KEY, envs[0]?.id ?? '');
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

/** 历史条目：发送时间 + 请求快照 */
export interface ApiHistoryItem {
  id: string;
  time: number;
  request: ApiRequestItem;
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
  // 历史含请求快照（可能带认证信息），加密存储
  secureSet(HISTORY_STORAGE_KEY, JSON.stringify(history));
}

/** 读取请求历史（最新在前） */
export function loadHistory(): ApiHistoryItem[] {
  return readHistory();
}

/**
 * 记录一次已发送的请求快照（最新在前，超上限截断）。
 * 与最近一条 method+url+body 相同的记录在 5 秒内视为重复发送，不重复记录。
 */
export function addHistory(request: ApiRequestItem): void {
  const history = readHistory();
  const key = JSON.stringify([request.method, request.url, request.body.content]);
  const last = history[0];
  if (last && last.time > Date.now() - 5000) {
    const lastKey = JSON.stringify([last.request.method, last.request.url, last.request.body.content]);
    if (lastKey === key) return;
  }
  history.unshift({ id: `hist_${crypto.randomUUID()}`, time: Date.now(), request });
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
  try {
    const raw = localStorage.getItem(COLLECTION_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ApiCollection[];
      return parsed.filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string');
    }
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persistCollections(collections: ApiCollection[]): void {
  persistLocal(COLLECTION_STORAGE_KEY, JSON.stringify(collections));
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 读取全部集合 */
export function loadCollections(): ApiCollection[] {
  return readCollections();
}

/** 新增或更新集合（upsert），完成后通知侧栏刷新 */
export function saveCollection(collection: ApiCollection): void {
  const collections = readCollections();
  const index = collections.findIndex((c) => c.id === collection.id);
  if (index >= 0) {
    collections[index] = collection;
  } else {
    collections.push(collection);
  }
  persistCollections(collections);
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
