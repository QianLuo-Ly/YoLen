import { dialog, BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import { assertSafeRequestUrl } from '../../security/trust';
import { checkApiRequest } from './apiValidate';
import { decodeResponseText } from './bodyEncoding';
import { proxyFetch } from '../../../proxy';
import type {
  ApiAuth,
  ApiFileResult,
  ApiImportResult,
  ApiRequestItem,
  ApiRequestData,
  ApiResponseResult,
  KeyValuePair
} from '@shared/types';
import { buildQueryString, messageOf, messageOfCause } from '@shared/utils';
import {
  applySetCookieHeaders,
  buildCookieHeader,
  loadCookieStore,
  mergeAndSaveRedirectCookies,
  mergeCookieHeader,
  selectCookiesForUrl,
  type StoredCookie
} from './apiCookies';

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

/** 删除某个头（大小写不敏感） */
function stripHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key];
  }
}

/** 取出并删除某个头（大小写不敏感），返回其值（不存在返回空串） */
function extractHeader(headers: Record<string, string>, name: string): string {
  let value = '';
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      value = headers[key];
      delete headers[key];
    }
  }
  return value;
}

/**
 * 读取响应中的 Set-Cookie 头（可能多条）。
 * 优先用 Headers.getSetCookie()（Node 20+/undici 会按 cookie 拆分）；缺失时回退为按
 * 「逗号 + 下一个 cookie 名」边界切分，避免被 Expires 里的逗号误切。
 */
function readSetCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = response.headers.get('set-cookie');
  return raw ? splitSetCookie(raw) : [];
}

/** 兜底切分多条 Set-Cookie（`,` 后紧跟 `name=` 才切；`Expires=Wed, 21 Oct...` 不会被切） */
function splitSetCookie(raw: string): string[] {
  return raw
    .split(/,(?=\s*[^;,=]+=)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 请求链路中的 cookie 上下文：手填 Cookie + 起始 origin + 内存 jar（每跳同步更新） */
interface CookieContext {
  /** 用户手填的 Cookie 头值（仅同源请求与 jar 合并；跨域跳转按凭据剥离处理） */
  manual: string;
  /** 起始请求 origin，用于判定重定向是否跨域 */
  origin: string;
  /** 内存 cookie 表（收到 Set-Cookie 后同步更新，保证下一跳可回填） */
  jar: StoredCookie[];
  /** 请求链路上逐跳收到的 Set-Cookie（url + 原始头），落盘时重放到最新持久化状态 */
  hops: Array<{ url: string; headers: string[] }>;
  /** 是否有 Set-Cookie 写入（决定是否落盘，避免无谓写放大） */
  dirty: boolean;
}

/** 计算某跳应发送的 Cookie 头值：同源合并手填值，跨域只回填目标域 jar cookie */
function cookieHeaderFor(url: URL, ctx: CookieContext): string {
  const jarCookie = buildCookieHeader(selectCookiesForUrl(ctx.jar, url.toString(), Date.now()));
  return mergeCookieHeader(url.origin === ctx.origin ? ctx.manual : '', jarCookie);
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

/** GET/HEAD 按规范不允许携带请求体：undici 会直接抛 TypeError，用户把 POST 改成 GET 后 body 面板内容残留是常见操作 */
function bodyAllowedForMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m !== 'GET' && m !== 'HEAD';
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
 * - 每一跳按目标域回填 Cookie jar（跨域只回填目标域自身 cookie，手填 Cookie 不跨域）
 * - 每跳的 Set-Cookie 立即写入内存 jar（登录跳转链可在下一跳直接生效）
 * - 最多 MAX_REDIRECTS 跳防重定向环；返回最终响应（status/url 取自最终响应）
 */
async function fetchFollowingRedirects(
  url: URL,
  init: FetchInit,
  injectedKeys: string[],
  ctx: CookieContext,
  redirectCount = 0
): Promise<{ response: Response; redirectCount: number }> {
  // 每跳重建 Cookie 头：先摘掉上一跳遗留的 Cookie，再按本跳目标域从 jar 回填
  const headers = { ...init.headers };
  stripHeader(headers, 'cookie');
  const cookie = cookieHeaderFor(url, ctx);
  if (cookie) headers.Cookie = cookie;

  // 经统一出网入口 proxyFetch：启用代理时自动走 CONNECT 隧道（含代理认证），未启用时代价为零
  const response = await proxyFetch(url, { ...init, headers, redirect: 'manual' });

  // 收集本跳 Set-Cookie 并同步进内存 jar（下一跳即可回填）
  const setCookies = readSetCookieHeaders(response);
  if (setCookies.length > 0) {
    ctx.jar = applySetCookieHeaders(ctx.jar, setCookies, url.toString(), Date.now());
    ctx.hops.push({ url: url.toString(), headers: setCookies });
    ctx.dirty = true;
  }

  const status = response.status;
  // 非 3xx 或 3xx 无 Location（如 304）：视为最终响应
  if (status < 300 || status >= 400) return { response, redirectCount };

  const location = response.headers.get('location');
  if (!location) return { response, redirectCount };
  // 中间 3xx 的响应体不会被任何人消费：redirect:'manual' 下 undici 不会自动 drain，
  // 不 cancel 就只能等 GC 回收连接。反复命中 302 的接口会攒住连接池 socket。
  await response.body?.cancel().catch(() => undefined);
  if (redirectCount >= MAX_REDIRECTS) {
    throw new Error(`重定向次数超过上限（${MAX_REDIRECTS} 跳），已停止跟随`);
  }

  // 目标 URL 校验：仅允许 http/https（SSRF 纵深防御，与首跳一致）
  const nextUrl = new URL(location, url);
  assertSafeRequestUrl(nextUrl.toString(), 'http');

  // 非同源跳转：剥离全部凭据头（Cookie 在下一跳由 cookieHeaderFor 重新按域回填）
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

  return fetchFollowingRedirects(nextUrl, nextInit, injectedKeys, ctx, redirectCount + 1);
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
  const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  // 按响应声明的字符集解码：老系统 text/html; charset=gbk 若固定按 UTF-8 解会整页乱码
  const text = decodeResponseText(bytes, response.headers.get('content-type'));
  return { text, sizeBytes, truncated };
}

/**
 * 发送 HTTP 请求（主进程执行，规避渲染进程 CORS 限制）。
 * 使用 Node 原生 fetch（undici），支持超时、响应体大小控制与安全重定向跟随；
 * 出网统一经 proxyFetch，启用代理设置时走配置的 HTTP 代理（见 main/proxy.ts）。
 * 入参逐项校验（见 checkApiRequest），校验失败不发起请求。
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
  let ctx: CookieContext | null = null;
  try {
    // SSRF 纵深防御：仅允许 http/https 目标
    const safeUrl = assertSafeRequestUrl(buildQueryString(request.url, request.params), 'http');
    const url = new URL(safeUrl);
    const headers = buildHeaders(request.headers);
    // 手填 Cookie 单独取出：同源请求与 jar 合并，跨域跳转时作为凭据一并剥离
    const manualCookie = extractHeader(headers, 'cookie');
    // 认证配置 → 注入 Authorization 头 / 查询参数（记录注入的凭据头，跨域跳转时剥离）
    const injectedKeys = applyAuth(url, headers, request.auth);
    const body = bodyAllowedForMethod(request.method) ? buildBody(request.body) : undefined;

    // Cookie jar：按域存储、发送前回填、收到 Set-Cookie 后写回（含所有重定向跳）
    ctx = {
      manual: manualCookie,
      origin: url.origin,
      jar: await loadCookieStore(),
      hops: [],
      dirty: false
    };
    const { response, redirectCount } = await fetchFollowingRedirects(
      url,
      { method: request.method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      injectedKeys,
      ctx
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
  } finally {
    // 放在 finally：重定向链中途抛错（超时 / 循环 / 非法 Location）时前面几跳收到的
    // Set-Cookie 也必须落盘，否则登录跳转链失败后会话 cookie 白白丢失。
    // 仅有 Set-Cookie 变更时才写盘；串行合并避免并发请求 last-writer-wins。
    if (ctx?.dirty) {
      try {
        await mergeAndSaveRedirectCookies(ctx.hops);
      } catch (error) {
        // cookie 落盘失败不影响本次请求结果，仅记录日志
        console.error('[api] Cookie jar 落盘失败:', messageOf(error));
      }
    }
  }
}

/** 当前聚焦窗口（对话框宿主） */
function hostWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
}

/** 导出时需脱敏的固定凭据头 key（大小写不敏感；与跨域跳转剥离的凭据头集合一致） */
const CREDENTIAL_HEADER_KEYS = new Set(['authorization', 'cookie', 'proxy-authorization']);
/**
 * 自定义凭据头名识别：按分隔符切词整段匹配（避免 Monkey 误伤），
 * 覆盖 X-API-Key / X-Auth-Token / X-Custom-Secret 等常见自定义认证头。
 */
const CREDENTIAL_HEADER_WORD_RE =
  /(?:^|[^a-z0-9])(?:api[-_]?keys?|access[-_]?keys?|keys?|tokens?|secrets?|auth|authorization|credentials?)(?:$|[^a-z0-9])/i;

/**
 * 是否为需要脱敏的凭据头名（大小写不敏感）
 * @param name 原始头名
 * @returns 命中凭据头返回 true
 */
export function isCredentialHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return CREDENTIAL_HEADER_KEYS.has(lower) || CREDENTIAL_HEADER_WORD_RE.test(lower);
}

/**
 * 导出前脱敏：把认证配置中的秘密值（basic 密码 / bearer token / apikey 值）
 * 与凭据头（Authorization / Cookie 等）的值替换为占位符，保留字段结构
 * （导入后仍可识别认证方式，重新填写即可）。
 * 凭据加密链路只覆盖应用内持久化；导出文件会离开应用，明文写盘即凭据泄漏，
 * 因此一律脱敏，返回值标记是否确实发生了脱敏（供 UI 提示用户）。
 * @param data 待导出的请求条目
 * @returns 脱敏后的副本与是否发生脱敏
 */
export function sanitizeForExport(data: ApiRequestItem): {
  sanitized: ApiRequestItem;
  stripped: boolean;
} {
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
    if (h.enabled && h.value && isCredentialHeaderName(h.key)) {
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
  // 结构校验：此前 data 为 null 时在 defaultPath 解引用处直接抛 TypeError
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
    return { ok: false, error: messageOf(error) };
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
  const filePath = filePaths[0];
  try {
    // 大小上限与 OpenAPI 导入一致：请求 JSON 虽小，也要防误选大文件打爆主进程
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_TEXT_FILE_BYTES) {
      return { ok: false, error: `文件过大（上限 ${MAX_TEXT_FILE_BYTES / 1024 / 1024}MB）` };
    }
    const text = await fs.readFile(filePath, 'utf-8');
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
    return { ok: false, error: messageOf(error) };
  }
}

/** 文本文件大小上限：5MB（OpenAPI 描述文件远小于此；防误选大文件撑爆渲染层） */
const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024;

/**
 * 选择文本文件并返回其内容（OpenAPI / Swagger 导入）。
 * 解析在渲染层完成（YAML 用 js-yaml、JSON 用 JSON.parse），主进程只负责读文件文本；
 * 这里做大小上限与结构化错误返回，避免渲染层直接读磁盘。
 */
export async function pickApiTextFile(): Promise<{
  ok: boolean;
  name?: string;
  text?: string;
  error?: string;
}> {
  const win = hostWindow();
  if (!win) return { ok: false, error: '无窗口' };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '导入 OpenAPI / Swagger 文件',
    filters: [
      { name: 'OpenAPI / Swagger', extensions: ['json', 'yaml', 'yml'] },
      { name: '全部文件', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (canceled || !filePaths[0]) return { ok: false };
  const filePath = filePaths[0];
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_TEXT_FILE_BYTES) {
      return { ok: false, error: `文件过大（上限 ${MAX_TEXT_FILE_BYTES / 1024 / 1024}MB）` };
    }
    const text = await fs.readFile(filePath, 'utf-8');
    const name = filePath.split(/[\\/]/).pop() ?? '';
    return { ok: true, name, text };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}
