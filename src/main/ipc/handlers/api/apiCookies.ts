import { app, ipcMain, safeStorage } from 'electron';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { IpcChannels, type ApiCookie } from '@shared/types';
import { ENC_PREFIX, messageOf } from '@shared/utils';
import { isTrustedSender } from '../../security/trust';
import { SECRET_MAX_CHARS } from '../../secret';

/**
 * Cookie jar（主进程维护，按域名存储，发送请求时自动回填）。
 *
 * 为什么需要它：API 客户端此前只能手填 Cookie 头，登录接口拿到 `Set-Cookie` 后无法自动带到后续请求，
 * 手动复制整串 Cookie 既易错又会在跨域重定向时把凭据泄漏出去。这里在**主进程**维护一份
 * 域隔离的 cookie 表，配合既有的「跨域跳转剥离凭据头」逻辑（api.ts 的 stripCredentialHeaders）：
 * - 同源请求：回填该域 cookie；
 * - 跨域重定向：先剥离手动 Cookie（既有的安全行为），再按新目标域回填其自身 cookie
 *   （等价浏览器行为——域 A 的 cookie 不会跑到域 B，但域 B 已有的 cookie 可以带上）。
 *
 * cookie 值属于凭据：列表接口回渲染层时**一律脱敏**（只留前 4 位 + `***`），不回显明文（AGENTS.md §5.3）；
 * 落盘前经 safeStorage 加密为 `enc:` 密文（与连接凭据同语义），安全存储不可用时告警后明文落盘、不静默。
 *
 * 存储：落在 userData 下的独立 JSON 文件（与 ssh known_hosts 同思路）。
 * 之所以不走通用键值存储：`store:*` 的 key 白名单在 shared 层（本任务范围内不可改），
 * 且 cookie 是「整体一份表」，独立文件更贴合其原子替换语义。
 *
 * 解析 / 匹配逻辑全部为纯函数（本文件上半部，无 electron 依赖），由 apiCookies.test.ts 覆盖：
 * cookie 解析一旦漂移会让所有登录态静默失效，必须有单测兜底。
 */

/** 存储文件（userData 下） */
const STORE_FILE = 'api-cookies.json';
/** cookie 总条数上限（防异常 Set-Cookie 灌爆存储/内存） */
const MAX_COOKIES = 1000;
/** 单个 cookie 值长度上限（字符） */
const MAX_COOKIE_VALUE_LEN = 8 * 1024;
/** 单条 Set-Cookie 头长度上限（字符） */
const MAX_SET_COOKIE_LEN = 16 * 1024;
/** 单次响应处理的 Set-Cookie 条数上限 */
const MAX_SET_COOKIE_COUNT = 100;

/** 主进程内存中的 cookie 记录（domain 已归一化为小写且不带前导点） */
export interface StoredCookie {
  domain: string;
  path: string;
  name: string;
  value: string;
  secure: boolean;
  httpOnly: boolean;
  /** true = 主机 cookie（Set-Cookie 未带 Domain 属性，仅精确匹配该主机） */
  hostOnly: boolean;
  /** 过期时间（ms epoch）；null = 会话 cookie（应用退出失效） */
  expires: number | null;
  /** 创建时间（ms epoch，用于排序/去重稳定） */
  created: number;
}

/* ===================== 纯函数：解析 ===================== */

/**
 * 计算请求路径的「默认 path」（RFC 6265 §5.1.4）：
 * Set-Cookie 未带 Path 属性时，取到最后一个 `/` 之前（不含）。
 */
export function defaultCookiePath(requestPath: string): string {
  if (!requestPath || requestPath[0] !== '/') return '/';
  const lastSlash = requestPath.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return requestPath.slice(0, lastSlash);
}

/** 域名归一化：小写并去掉前导点 */
function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\.+/, '');
}

/**
 * 解析单条 `Set-Cookie` 头。
 * - 按 `;` 切分（`Expires` 内只有逗号没有分号，切分安全）
 * - Max-Age 优先于 Expires（RFC 6265 §5.3）
 * - 带 Domain 属性时必须能域匹配请求主机，否则视为非法 cookie 丢弃
 * 返回 null 表示该头非法 / 为空名 cookie。
 */
export function parseSetCookie(
  header: string,
  requestUrl: string,
  now: number = Date.now()
): StoredCookie | null {
  if (!header || header.length > MAX_SET_COOKIE_LEN) return null;
  const url = safeUrl(requestUrl);
  if (!url) return null;
  const hostname = url.hostname.toLowerCase();
  const requestPath = url.pathname || '/';

  const segments = header.split(';');
  const first = segments[0];
  const eq = first.indexOf('=');
  if (eq <= 0) return null; // 无 `=` 或名为空
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name || name.length > 256 || value.length > MAX_COOKIE_VALUE_LEN) return null;

  let domainAttr: string | null = null;
  let path: string | null = null;
  let secure = false;
  let httpOnly = false;
  let expires: number | null = null;
  let maxAge: number | null = null;

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const idx = seg.indexOf('=');
    const attrName = (idx === -1 ? seg : seg.slice(0, idx)).trim().toLowerCase();
    const attrValue = idx === -1 ? '' : seg.slice(idx + 1).trim();
    switch (attrName) {
      case 'domain':
        if (attrValue) domainAttr = attrValue;
        break;
      case 'path':
        if (attrValue) path = attrValue;
        break;
      case 'secure':
        secure = true;
        break;
      case 'httponly':
        httpOnly = true;
        break;
      case 'expires': {
        const parsed = Date.parse(attrValue);
        if (!Number.isNaN(parsed)) expires = parsed;
        break;
      }
      case 'max-age': {
        const n = Number(attrValue);
        if (Number.isFinite(n)) maxAge = n;
        break;
      }
      default:
        // SameSite 等属性对「主进程回填」语义无影响，忽略
        break;
    }
  }

  // 过期时间：Max-Age（秒）优先；<=0 表示立即过期（删除）
  if (maxAge !== null) expires = maxAge <= 0 ? now - 1 : now + maxAge * 1000;

  let hostOnly = true;
  let domain = hostname;
  if (domainAttr) {
    const normalized = normalizeDomain(domainAttr);
    // 必须是请求主机的域或子域，否则该 cookie 非法（防第三方域注入）
    if (!normalized || !domainMatches(normalized, hostname)) return null;
    domain = normalized;
    hostOnly = false;
  }

  const finalPath = path && path[0] === '/' ? path : defaultCookiePath(requestPath);

  return {
    domain,
    path: finalPath,
    name,
    value,
    secure,
    httpOnly,
    hostOnly,
    expires,
    created: now
  };
}

/* ===================== 纯函数：匹配 ===================== */

/** 域匹配：hostOnly 需精确相等；域 cookie 允许子域（host 等于域或以 `.domain` 结尾） */
export function domainMatches(cookieDomain: string, hostname: string): boolean {
  const d = normalizeDomain(cookieDomain);
  const h = hostname.trim().toLowerCase();
  if (!d || !h) return false;
  return h === d || h.endsWith(`.${d}`);
}

/** 路径匹配（RFC 6265 §5.1.4） */
export function cookiePathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith('/')) return true;
  return requestPath.charAt(cookiePath.length) === '/';
}

/** 是否已过期（会话 cookie 永不过期，由应用退出统一失效） */
export function isExpired(cookie: StoredCookie, now: number): boolean {
  return cookie.expires !== null && cookie.expires <= now;
}

/** 清理已过期 cookie，返回新数组 */
export function pruneExpired(cookies: StoredCookie[], now: number): StoredCookie[] {
  return cookies.filter((c) => !isExpired(c, now));
}

/**
 * 选出适用于某 URL 的 cookie：域 / 路径匹配、未过期、secure 仅走 https。
 * 排序：路径长者优先（RFC 建议，保证更具体的 cookie 生效）。
 */
export function selectCookiesForUrl(
  cookies: StoredCookie[],
  requestUrl: string,
  now: number = Date.now()
): StoredCookie[] {
  const url = safeUrl(requestUrl);
  if (!url) return [];
  const https = url.protocol === 'https:';
  const hostname = url.hostname.toLowerCase();
  const requestPath = url.pathname || '/';
  return cookies
    .filter(
      (c) =>
        !isExpired(c, now) &&
        (!c.secure || https) &&
        (c.hostOnly ? c.domain === hostname : domainMatches(c.domain, hostname)) &&
        cookiePathMatches(c.path, requestPath)
    )
    .sort((a, b) => b.path.length - a.path.length || a.created - b.created);
}

/** 构造 `Cookie` 请求头值（`a=1; b=2`）；同名保留路径更具体者（已在 select 阶段排序） */
export function buildCookieHeader(cookies: StoredCookie[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const c of cookies) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    parts.push(`${c.name}=${c.value}`);
  }
  return parts.join('; ');
}

/**
 * 合并用户手填的 Cookie 头与 jar 回填值（跨域跳转时只保留 jar，不合并手填）。
 * 同名以手填值优先（用户显式配置优先于自动回填）。
 */
export function mergeCookieHeader(manual: string, jar: string): string {
  // 无 `=` 的片段不是合法的 name=value 对（RFC 6265 cookie-pair 语法），直接透传不参与去重；
  // 此前 indexOf('=') 为 -1 时 slice(0,-1) 会截出错误键名，误判同名导致 jar cookie 被错误剔除
  const nameOf = (p: string): string | null => {
    const eq = p.indexOf('=');
    return eq <= 0 ? null : p.slice(0, eq).trim().toLowerCase();
  };
  const manualPairs = manual
    ? manual
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const manualNames = new Set(manualPairs.map(nameOf).filter((n): n is string => n !== null));
  const jarPairs = jar
    ? jar
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((p) => {
          const n = nameOf(p);
          return n === null || !manualNames.has(n);
        })
    : [];
  return [...manualPairs, ...jarPairs].join('; ');
}

/* ===================== 纯函数：写入 / 脱敏 ===================== */

/** upsert：同 domain + path + name 覆盖（保留 created 以稳定排序）；已过期条目顺手剔除 */
export function upsertCookie(cookies: StoredCookie[], incoming: StoredCookie): StoredCookie[] {
  const key = `${incoming.domain}\n${incoming.path}\n${incoming.name}`;
  const next = cookies.filter((c) => `${c.domain}\n${c.path}\n${c.name}` !== key);
  // 覆盖已有同名 cookie 时沿用其创建时间（排序稳定）
  const existing = cookies.find((c) => `${c.domain}\n${c.path}\n${c.name}` === key);
  next.push(existing ? { ...incoming, created: existing.created } : incoming);
  return next;
}

/**
 * 应用一批 Set-Cookie 头到 cookie 表：逐条解析 → upsert → 剔除过期 → 超上限淘汰最旧。
 * 返回新数组（不修改入参）。
 */
export function applySetCookieHeaders(
  cookies: StoredCookie[],
  headers: string[],
  requestUrl: string,
  now: number = Date.now()
): StoredCookie[] {
  let next = cookies;
  for (const header of headers.slice(0, MAX_SET_COOKIE_COUNT)) {
    const parsed = parseSetCookie(header, requestUrl, now);
    if (!parsed) continue;
    next = upsertCookie(next, parsed);
  }
  next = pruneExpired(next, now);
  if (next.length > MAX_COOKIES) {
    // 按创建时间升序淘汰最旧
    next = [...next].sort((a, b) => a.created - b.created).slice(next.length - MAX_COOKIES);
  }
  return next;
}

/** cookie 值脱敏：只保留前 4 位 + `***`（值 ≤ 4 位时全部隐藏） */
export function sanitizeCookieValue(value: string): string {
  return value.length > 4 ? `${value.slice(0, 4)}***` : '***';
}

/** 内部记录 → 可回渲染层的 ApiCookie（值脱敏） */
export function toApiCookie(cookie: StoredCookie): ApiCookie {
  return {
    domain: cookie.domain,
    path: cookie.path,
    name: cookie.name,
    value: sanitizeCookieValue(cookie.value),
    secure: cookie.secure || undefined,
    httpOnly: cookie.httpOnly || undefined,
    expires: cookie.expires ?? undefined
  };
}

/** 存储文件 → 内部记录：逐项形状校验，损坏项丢弃（防坏数据导致整个 jar 不可用） */
export function normalizeCookieStore(raw: unknown): StoredCookie[] {
  if (!raw || typeof raw !== 'object') return [];
  const list = (raw as { cookies?: unknown }).cookies;
  if (!Array.isArray(list)) return [];
  const out: StoredCookie[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Partial<StoredCookie>;
    if (
      typeof c.domain !== 'string' ||
      !c.domain ||
      typeof c.path !== 'string' ||
      typeof c.name !== 'string' ||
      !c.name ||
      typeof c.value !== 'string'
    ) {
      continue;
    }
    out.push({
      domain: c.domain,
      path: c.path,
      name: c.name,
      // 值可能是 `enc:` 密文（base64 后比明文长 ~1/3）：此处不做长度截断（会截坏密文），
      // 明文长度上限在 loadCookieStore 解密后统一 clamp
      value: c.value,
      secure: c.secure === true,
      httpOnly: c.httpOnly === true,
      hostOnly: c.hostOnly !== false,
      expires: typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : null,
      created: typeof c.created === 'number' && Number.isFinite(c.created) ? c.created : 0
    });
  }
  return out;
}

/** 安全解析 URL（非法返回 null，纯函数边界不抛错） */
function safeUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/* ===================== 文件持久化（含 electron 依赖） ===================== */

let dirReady: Promise<void> | null = null;
function ensureUserDataDir(): Promise<void> {
  dirReady ??= mkdir(app.getPath('userData'), { recursive: true })
    .then(() => undefined)
    .catch((error: unknown) => {
      dirReady = null;
      throw error;
    });
  return dirReady;
}

function cookieFile(): string {
  return join(app.getPath('userData'), STORE_FILE);
}

/* ===== cookie 值加解密（safeStorage；§5.3 凭据禁明文持久化）===== */

/** safeStorage 不可用时的明文落盘告警（每进程一次，与连接凭据的降级策略一致：告警而非静默） */
let plaintextWarned = false;
function warnPlaintextOnce(): void {
  if (plaintextWarned) return;
  plaintextWarned = true;
  console.error(
    '[api-cookies] 系统安全存储不可用，cookie 值将以明文保存（重启后登录态仍可用，但磁盘可读）'
  );
}

/** 明文 → `enc:` 密文；安全存储不可用时告警后原样返回（不静默降级也不中断登录流程） */
function protectValue(value: string): string {
  if (!value || !safeStorage.isEncryptionAvailable()) {
    if (value) warnPlaintextOnce();
    return value;
  }
  return ENC_PREFIX + safeStorage.encryptString(value).toString('base64');
}

/** `enc:` 密文 → 明文；非密文原样返回。解密失败/密文超限返回 null（由调用方丢弃该条） */
function unprotectValue(value: string): string | null {
  if (!value.startsWith(ENC_PREFIX)) return value;
  const cipher = value.slice(ENC_PREFIX.length);
  if (cipher.length > SECRET_MAX_CHARS) return null;
  try {
    return safeStorage.decryptString(Buffer.from(cipher, 'base64'));
  } catch {
    // 解密失败（换机器 / 系统密钥变更）：旧密文无法还原，视同会话失效丢弃，不把密文当值用
    return null;
  }
}

/** 读取 cookie 表（文件不存在/损坏 → 空表；绝不静默覆盖损坏文件） */
export async function loadCookieStore(): Promise<StoredCookie[]> {
  let raw: string;
  try {
    raw = await readFile(cookieFile(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[api-cookies] 读取失败:', messageOf(error));
    }
    return [];
  }
  let stored: StoredCookie[];
  try {
    stored = normalizeCookieStore(JSON.parse(raw));
  } catch {
    const backup = `${cookieFile()}.corrupt-${Date.now()}.bak`;
    await rename(cookieFile(), backup).catch(() => undefined);
    console.error(`[api-cookies] 存储损坏，已备份为 ${backup}`);
    return [];
  }
  // 逐条还原：密文解不开的条目丢弃（旧会话无法恢复，视同过期），明文在内存里 clamp 到上限
  const out: StoredCookie[] = [];
  for (const c of stored) {
    const value = unprotectValue(c.value);
    if (value === null) {
      console.error(`[api-cookies] cookie 解密失败已丢弃（domain=${c.domain} name=${c.name}）`);
      continue;
    }
    out.push({ ...c, value: value.slice(0, MAX_COOKIE_VALUE_LEN) });
  }
  return out;
}

/** 原子写入 cookie 表（临时文件 → fsync → rename；值先经 safeStorage 加密） */
export async function saveCookieStore(cookies: StoredCookie[]): Promise<void> {
  await ensureUserDataDir();
  const file = cookieFile();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tmp, 'w');
  try {
    // version 2：值字段由明文改为 `enc:` 密文（version 1 文件读入时按「非 enc: 即明文」兼容）
    await handle.writeFile(
      JSON.stringify({
        version: 2,
        cookies: cookies.map((c) => ({ ...c, value: protectValue(c.value) }))
      }),
      'utf-8'
    );
    await handle.sync();
    await handle.close();
    await rename(tmp, file);
  } catch (error) {
    // writeFile / sync / rename 任一步失败都清掉 tmp（与 store.ts writeKey 同一约定）：
    // 否则磁盘满时每次写入残留一个 .tmp 会越积越多。close 本身失败时 tmp 也需清理。
    await handle.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/**
 * 读-改-写串行队列：并发请求各自「读表 → 合并 Set-Cookie → 写盘」会互相覆盖，
 * 导致先到的 cookie 丢失。串行化保证写入顺序（发送流程内部已用内存 jar，此处兜底其它入口）。
 */
let mutateChain: Promise<unknown> = Promise.resolve();
function enqueueMutate<T>(task: () => Promise<T>): Promise<T> {
  const next = mutateChain.then(task, task);
  mutateChain = next.catch(() => undefined);
  return next;
}

/** 应用一批 Set-Cookie 到持久化表（供 handler / 测试入口使用） */
export async function storeSetCookieHeaders(
  headers: string[],
  requestUrl: string,
  now: number = Date.now()
): Promise<void> {
  if (headers.length === 0) return;
  await enqueueMutate(async () => {
    const cookies = await loadCookieStore();
    const next = applySetCookieHeaders(cookies, headers, requestUrl, now);
    await saveCookieStore(next);
  });
}

/**
 * 将一条请求链路（含重定向逐跳）收到的 Set-Cookie 合并进持久化表并写盘。
 * 请求侧持有的是发送时刻的内存 jar 快照；并发请求若各自整体覆盖写盘会
 * last-writer-wins 丢掉对方写入的 cookie——此处改为在串行队列里把本链路的
 * Set-Cookie 重放到**最新**持久化状态之上，只合并增量。
 */
export async function mergeAndSaveRedirectCookies(
  hops: Array<{ url: string; headers: string[] }>,
  now: number = Date.now()
): Promise<void> {
  if (hops.length === 0) return;
  await enqueueMutate(async () => {
    let cookies = await loadCookieStore();
    for (const hop of hops) {
      cookies = applySetCookieHeaders(cookies, hop.headers, hop.url, now);
    }
    await saveCookieStore(cookies);
  });
}

/** 列出全部 cookie（值脱敏后回渲染层） */
export async function listStoredCookies(): Promise<ApiCookie[]> {
  const cookies = pruneExpired(await loadCookieStore(), Date.now());
  return cookies
    .map(toApiCookie)
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
}

/** 清空 cookie：传 domain 只清该域（含其子域），否则清空全部 */
export async function clearStoredCookies(domain?: string): Promise<void> {
  await enqueueMutate(async () => {
    if (!domain) {
      await saveCookieStore([]);
      return;
    }
    const target = normalizeDomain(domain);
    const cookies = await loadCookieStore();
    // 域 cookie 与主机 cookie 都按「等于或子域」匹配，与浏览器清除语义一致
    // （domainMatches(target, c.domain)：c.domain 属于 target 或其为 target 子域时命中）
    const kept = cookies.filter((c) => !domainMatches(target, c.domain));
    await saveCookieStore(kept);
  });
}

/* ===================== IPC handler ===================== */

/** 域名参数校验：非空、长度、字符集（§5.2 #1/#2/#5） */
function isValidDomain(value: string): boolean {
  return value.length > 0 && value.length <= 253 && /^[a-z0-9.-]+$/i.test(value);
}

/** 注册 Cookie jar 相关 IPC 通道（可信来源守卫由 trust.ts 全局安装，此处双重校验） */
export function registerApiCookieHandlers(): void {
  ipcMain.handle(
    IpcChannels.API_LIST_COOKIES,
    async (event): Promise<{ ok: boolean; cookies: ApiCookie[]; error?: string }> => {
      if (!isTrustedSender(event)) return { ok: false, cookies: [], error: 'IPC 调用来源不可信' };
      try {
        return { ok: true, cookies: await listStoredCookies() };
      } catch (error) {
        return { ok: false, cookies: [], error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.API_CLEAR_COOKIES,
    async (event, domain: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedSender(event)) return { ok: false, error: 'IPC 调用来源不可信' };
      if (domain !== undefined && (typeof domain !== 'string' || !isValidDomain(domain))) {
        return { ok: false, error: '域名不合法' };
      }
      try {
        await clearStoredCookies(typeof domain === 'string' ? domain : undefined);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );
}
