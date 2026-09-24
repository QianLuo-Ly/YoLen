import { dialog, BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import { assertSafeRequestUrl } from '../trust';
import { checkApiRequest } from './apiValidate';
import { proxyFetch } from '../../proxy';
import type {
  ApiAuth,
  ApiFileResult,
  ApiImportResult,
  ApiRequestItem,
  ApiRequestData,
  ApiResponseResult,
  KeyValuePair
} from '@shared/types';
import { buildQueryString, messageOfCause } from '@shared/utils';

/** 响应体大小上限：10 MB（超出截断显示） */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** 请求超时：30 秒 */
const REQUEST_TIMEOUT_MS = 30_000;
/** 手动跟随重定向的最大跳数（防重定向环） */
const MAX_REDIRECTS = 5;
/** 跨域跳转时必须剥离的凭据头（大小写不敏感） */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

/** 过滤并构造请求头 */
function buildHeaders(pairs: KeyValuePair[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const h of pairs) {
    if (!h.enabled || !h.key) continue;
    headers[h.key] = h.value;
  }
  return headers;
}

/** 根据认证配置注入 Authorization 头或查询参数（显式认证优先于手动头），返回注入的凭据头 key（小写） */
function applyAuth(url: URL, headers: Record<string, string>, auth: ApiAuth | undefined): string[] {
  const injected: string[] = [];
  if (!auth) return injected;
  switch (auth.type) {
    case 'basic': {
      const username = auth.basic?.username ?? '';
      const password = auth.basic?.password ?? '';
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      injected.push('authorization');
      break;
    }
    case 'bearer': {
      const token = auth.bearer?.token;
      if (token) {
        headers.Authorization = `Bearer ${token}`;
        injected.push('authorization');
      }
      break;
    }
    case 'apikey': {
      const key = auth.apikey?.key ?? '';
      if (!key) break;
      if (auth.apikey?.addTo === 'query') {
        url.searchParams.set(key, auth.apikey?.value ?? '');
      } else {
        headers[key] = auth.apikey?.value ?? '';
        injected.push(key.toLowerCase());
      }
      break;
    }
    case 'none':
    default:
      break;
  }
  return injected;
}

/** 根据请求体类型构造 body 字符串（none 返回 undefined；历史数据中的 form 按原文透传） */
function buildBody(body: ApiRequestData['body']): string | undefined {
  if (body.type === 'none' || !body.content) return undefined;
  // 原样发送（JSON 也按原文，非法 JSON 同样透传）
  return body.content;
}

/** 两个 URL 是否同源（协议 + 主机 + 端口） */
function isSameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port;
}

/** 剥离凭据头：跨域跳转时删除 Authorization / Cookie 及认证配置注入的头，避免凭据泄露到重定向目标 */
function stripCredentialHeaders(headers: Record<string, string>, injectedKeys: string[]): void {
  for (const key of Object.keys(headers)) {
    if (
      CREDENTIAL_HEADERS.includes(key.toLowerCase()) ||
      injectedKeys.includes(key.toLowerCase())
    ) {
      delete headers[key];
    }
  }
}

/** 重定向语义：303 一律转 GET 并丢弃 body；301/302 仅 POST 转 GET（与浏览器/undici 的 follow 语义一致） */
function redirectSemantics(status: number, method: string): { method: string; dropBody: boolean } {
  if (status === 303 && method !== 'HEAD') return { method: 'GET', dropBody: true };
  if ((status === 301 || status === 302) && method === 'POST') {
    return { method: 'GET', dropBody: true };
  }
  return { method, dropBody: false };
}

interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

/**
 * 手动跟随重定向（fetch redirect:'manual'，避免默认 follow 把自定义凭据头带到跨域目标）：
 * - 收到 3xx 时解析 Location，用 new URL(location, url) 校验协议（http/https，复用 assertSafeRequestUrl）
 * - 非同源跳转剥离全部凭据头（Authorization / Cookie / apiKey 注入的头）
 * - 最多 MAX_REDIRECTS 跳防重定向环；返回最终响应（status/url 取自最终响应）
 */
async function fetchFollowingRedirects(
  url: URL,
  init: FetchInit,
  injectedKeys: string[],
  redirectCount = 0
): Promise<{ response: Response; redirectCount: number }> {
  // 经统一出网入口 proxyFetch：启用代理时自动走 CONNECT 隧道（含代理认证），未启用时代价为零
  const response = await proxyFetch(url, { ...init, redirect: 'manual' });
  const status = response.status;
  // 非 3xx 或 3xx 无 Location（如 304）：视为最终响应
  if (status < 300 || status >= 400) return { response, redirectCount };

  const location = response.headers.get('location');
  if (!location) return { response, redirectCount };
  if (redirectCount >= MAX_REDIRECTS) {
    throw new Error(`重定向次数超过上限（${MAX_REDIRECTS} 跳），已停止跟随`);
  }

  // 目标 URL 校验：仅允许 http/https（SSRF 纵深防御，与首跳一致）
  const nextUrl = new URL(location, url);
  assertSafeRequestUrl(nextUrl.toString(), 'http');

  // 非同源跳转：剥离全部凭据头
  let nextInit = init;
  if (!isSameOrigin(url, nextUrl)) {
    const nextHeaders = { ...init.headers };
    stripCredentialHeaders(nextHeaders, injectedKeys);
    nextInit = { ...init, headers: nextHeaders };
  }
  // 303 / 301+POST 等重定向语义：转 GET 并丢弃 body
  const redirected = redirectSemantics(status, init.method);
  if (redirected.dropBody || redirected.method !== init.method) {
    nextInit = { ...nextInit, method: redirected.method, body: undefined };
  }

  return fetchFollowingRedirects(nextUrl, nextInit, injectedKeys, redirectCount + 1);
}

/** 流式读取响应体：最多保留 MAX_BODY_BYTES 字节，sizeBytes 报告实际读到的总字节数（读到中止为止） */
async function readBodyStream(
  response: Response
): Promise<{ text: string; sizeBytes: number; truncated: boolean }> {
  if (!response.body) return { text: '', sizeBytes: 0, truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let sizeBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sizeBytes += value.byteLength;
      if (sizeBytes > MAX_BODY_BYTES) {
        // 超出上限：只保留前 MAX_BODY_BYTES 字节，随后中止读取（避免大响应全量缓冲 OOM）
        const keep = MAX_BODY_BYTES - (sizeBytes - value.byteLength);
        if (keep > 0) chunks.push(value.subarray(0, keep));
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
  return { text, sizeBytes, truncated };
}

/**
 * 发送 HTTP 请求（主进程执行，规避渲染进程 CORS 限制）。
 * 使用 Node 原生 fetch（undici），支持超时、响应体大小控制与安全重定向跟随；
 * 出网统一经 proxyFetch，启用代理设置时走配置的 HTTP 代理（见 main/proxy.ts）。
 * 入参按 §5.2 校验（见 checkApiRequest），校验失败不发起请求。
 */
export async function sendApiRequest(data: unknown): Promise<ApiResponseResult> {
  const start = Date.now();
  const invalid = checkApiRequest(data);
  if (invalid) {
    return {
      ok: false,
      status: 0,
      statusText: '',
      headers: {},
      bodyText: '',
      sizeBytes: 0,
      durationMs: Date.now() - start,
      error: invalid
    };
  }
  const request = data as ApiRequestData;
  try {
    // SSRF 纵深防御：仅允许 http/https 目标
    const safeUrl = assertSafeRequestUrl(buildQueryString(request.url, request.params), 'http');
    const url = new URL(safeUrl);
    const headers = buildHeaders(request.headers);
    // 认证配置 → 注入 Authorization 头 / 查询参数（记录注入的凭据头，跨域跳转时剥离）
    const injectedKeys = applyAuth(url, headers, request.auth);
    const body = buildBody(request.body);

    const { response, redirectCount } = await fetchFollowingRedirects(
      url,
      { method: request.method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      injectedKeys
    );

    const { text, sizeBytes, truncated } = await readBodyStream(response);
    let bodyText = truncated ? `${text}\n\n[响应体超过 10MB，已截断显示]\n` : text;
    if (redirectCount > 0) {
      // 展示最终落地地址（status/url 均来自最终响应）
      bodyText += `\n[已跟随 ${redirectCount} 次重定向，最终地址: ${response.url}]\n`;
    }

    return {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      bodyText,
      sizeBytes,
      durationMs: Date.now() - start
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      statusText: '',
      headers: {},
      bodyText: '',
      sizeBytes: 0,
      durationMs: Date.now() - start,
      error: messageOfCause(error)
    };
  }
}

/** 当前聚焦窗口（对话框宿主） */
function hostWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
}

/** 导出时需脱敏的凭据头 key（大小写不敏感；与跨域跳转剥离的凭据头集合一致） */
const CREDENTIAL_HEADER_KEYS = new Set(['authorization', 'cookie', 'proxy-authorization']);

/**
 * 导出前脱敏：把认证配置中的秘密值（basic 密码 / bearer token / apikey 值）
 * 与凭据头（Authorization / Cookie 等）的值替换为占位符，保留字段结构
 * （导入后仍可识别认证方式，重新填写即可）。
 * 凭据加密链路只覆盖应用内持久化；导出文件会离开应用，明文写盘违反 AGENTS.md §5.3，
 * 因此一律脱敏，返回值标记是否确实发生了脱敏（供 UI 提示用户）。
 */
function sanitizeForExport(data: ApiRequestItem): { sanitized: ApiRequestItem; stripped: boolean } {
  let stripped = false;
  const sanitized: ApiRequestItem = {
    ...data,
    auth: data.auth ? { ...data.auth } : undefined,
    // headers 非数组时置空：导出不该因为没有请求头就整体失败（旧数据/手工构造的条目）
    headers: Array.isArray(data.headers) ? data.headers.map((h) => ({ ...h })) : []
  };
  if (sanitized.auth) {
    if (sanitized.auth.basic) {
      if (sanitized.auth.basic.password) {
        sanitized.auth.basic = { ...sanitized.auth.basic, password: '***' };
        stripped = true;
      }
    }
    if (sanitized.auth.bearer?.token) {
      sanitized.auth.bearer = { token: '***' };
      stripped = true;
    }
    if (sanitized.auth.apikey?.value) {
      sanitized.auth.apikey = { ...sanitized.auth.apikey, value: '***' };
      stripped = true;
    }
  }
  for (const h of sanitized.headers) {
    if (h.enabled && h.value && CREDENTIAL_HEADER_KEYS.has(h.key.trim().toLowerCase())) {
      h.value = '***';
      stripped = true;
    }
  }
  return { sanitized, stripped };
}

/** 导出请求到 JSON 文件（保存对话框）；认证凭据一律脱敏后写入 */
export async function exportApiRequest(data: unknown): Promise<ApiFileResult> {
  const win = hostWindow();
  if (!win) return { ok: false, error: '无窗口' };
  // 结构校验：此前 data 为 null 时在 defaultPath 解引用处直接抛 TypeError（§5.2 #5）
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: '请求数据不合法' };
  }
  const item = data as ApiRequestItem;
  if (item.name !== undefined && typeof item.name !== 'string') {
    return { ok: false, error: '请求名称不合法' };
  }
  // 文件名取用户给定名称（无则回退 request），长度受限防超长文件名
  const fileName = (item.name ?? '').trim().slice(0, 120) || 'request';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出请求',
    defaultPath: `${fileName}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (canceled || !filePath) return { ok: false };
  try {
    const { sanitized, stripped } = sanitizeForExport(item);
    await fs.writeFile(filePath, JSON.stringify(sanitized, null, 2), 'utf-8');
    return { ok: true, path: filePath, strippedCredentials: stripped };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 从 JSON 文件导入请求（打开对话框），返回完整请求条目；形状校验后交给渲染层补全缺省字段 */
export async function importApiRequest(): Promise<ApiImportResult> {
  const win = hostWindow();
  if (!win) return { ok: false, error: '无窗口' };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '导入请求',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths[0]) return { ok: false };
  try {
    const text = await fs.readFile(filePaths[0], 'utf-8');
    const data = JSON.parse(text) as ApiRequestItem;
    // 结构校验：id/name/url 必须为字符串，kind 必须是已知类型；其余字段（headers/params/body 等）
    // 由渲染层 withRequestDefaults 补全，此处只防「根本不是请求文件」与超长输入
    const KIND_SET = new Set(['http', 'websocket', 'sse', 'graphql', 'socketio']);
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.id !== 'string' ||
      !data.id.trim() ||
      data.id.length > 512 ||
      typeof data.name !== 'string' ||
      typeof data.url !== 'string' ||
      data.url.length > 8192 ||
      (data.kind !== undefined && !KIND_SET.has(data.kind))
    ) {
      return { ok: false, error: '不是有效的 YoLen 请求文件' };
    }
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
