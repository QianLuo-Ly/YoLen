import type { ApiItemKind, ApiRequestItem, EnvVar } from '@shared/types';

/** 请求列表持久化键 */
const STORAGE_KEY = 'yolen.api.requests';
/** 请求列表变更事件名（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:api-requests-changed';
/** 环境变量持久化键 */
const ENV_STORAGE_KEY = 'yolen.api.env';
/** 环境变量变更事件名 */
const ENV_CHANGE_EVENT = 'yolen:api-env-changed';

/** 兼容旧数据：无 kind 字段的条目视为 http */
function normalize(item: ApiRequestItem): ApiRequestItem {
  return item.kind ? item : { ...item, kind: 'http' };
}

function readAll(): ApiRequestItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return (JSON.parse(raw) as ApiRequestItem[]).map(normalize);
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persist(requests: ApiRequestItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(requests));
  } catch {
    // 持久化失败不阻断
  }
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

/** 记录请求最近发送时间（发送成功或失败都记录，用于历史排序） */
export function touchRequest(id: string): void {
  const requests = readAll();
  const req = requests.find((r) => r.id === id);
  if (!req) return;
  req.lastSentAt = Date.now();
  persist(requests);
}

/** 切换请求收藏状态（收藏的请求在侧栏置顶显示） */
export function toggleFavorite(id: string): void {
  const requests = readAll();
  const req = requests.find((r) => r.id === id);
  if (!req) return;
  req.favorite = !req.favorite;
  persist(requests);
}

/* ===== 环境变量 ===== */

function readEnvVars(): EnvVar[] {
  try {
    const raw = localStorage.getItem(ENV_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as EnvVar[];
      return parsed.filter((v) => typeof v.key === 'string' && typeof v.value === 'string');
    }
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persistEnvVars(vars: EnvVar[]): void {
  try {
    localStorage.setItem(ENV_STORAGE_KEY, JSON.stringify(vars));
  } catch {
    // 持久化失败不阻断
  }
  window.dispatchEvent(new CustomEvent(ENV_CHANGE_EVENT));
}

/** 读取全部环境变量 */
export function loadEnvVars(): EnvVar[] {
  return readEnvVars();
}

/** 保存环境变量列表，完成后通知订阅者 */
export function saveEnvVars(vars: EnvVar[]): void {
  persistEnvVars(vars.filter((v) => v.key.trim() !== ''));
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
export function resolveEnvText(text: string, vars: EnvVar[] = readEnvVars()): string {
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
    ...init
  };
}
