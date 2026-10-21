import type { ProxyTestResult } from '@shared/types/ipc';
import { SettingKeys } from '@shared/types/settings';
import { messageOf } from '@shared/utils';
import { lazyRequire } from './lazyRequire';
import { onStoreWrite, readStoreValue } from './ipc/handlers/store';
import { SECRET_MAX_CHARS, resolveSecret } from './ipc/secret';

/**
 * 主进程出网代理（统一出口）。
 *
 * 背景：设置页早就允许配置 HTTP 代理（proxy.enabled / host / port / username / password），
 * 密码也确实加了密写进 settings 键——但**没有任何一处出网代码读取它**：
 * API 请求（handlers/api.ts）与驱动下载（drivers/install.ts）走 Node 原生 fetch（undici）直连，
 * 更新检查与安装包下载（handlers/updater.ts）走 Electron net.fetch（Chromium 网络栈）直连。
 * 界面配了个寂寞：企业内网强制出网时，接口调不通、驱动装不上、更新检查静默失败。
 *
 * 本模块是**唯一**的代理配置消费者与出网收口：
 * - 全部主进程 HTTP(S) 出网统一走 proxyFetch（module 外不再直接调 fetch / net.fetch）
 * - 启用代理时挂 undici ProxyAgent（CONNECT 隧道，支持 https 目标与代理认证）
 * - 未启用代理时行为与改动前完全一致（不附加 dispatcher，零回归）
 *
 * 为什么用 undici dispatcher，而不是 Electron 的 session.setProxy：
 * 1. 主进程全局 fetch 是 Node 实现（undici），根本不经过 Chromium 网络栈，session.setProxy 对它无效；
 * 2. 改用 net.fetch 会把请求交给 Chromium（自带 cookie 管理、受限 header 黑名单、缓存/HSTS 介入），
 *    对「要求完全掌控请求」的 API 调试工具是功能退化；
 * 3. session 级代理会影响该 session 的所有请求（含窗口加载），配置错误可能连页面都打不开。
 * dispatcher 只替换传输层，请求语义完全不变。
 */

/** 代理配置所在的存储键（与 renderer/utils/persist.ts 的 FILE_KEYS 映射一致） */
const SETTINGS_KEY = 'settings';

/**
 * 配置缓存 TTL（毫秒）：兜底机制。
 * 正常路径下渲染层改设置 → store 落盘 → onStoreWrite 立即失效缓存，无需等 TTL；
 * TTL 只用于兜住「其它写入途径」（如直接改磁盘文件后重启前）导致的脏读。
 */
const CACHE_TTL_MS = 3_000;

/** 主机名合法性：允许域名 / IPv4 / IPv6 字面量（不含协议、凭据、路径符号） */
const HOST_RE = /^[A-Za-z0-9\-._:[\]]+$/;
/** 主机名长度上限（DNS 名称上限 253，防超长输入参与 URL 构造） */
const MAX_HOST_LEN = 253;
/** 代理用户名长度上限（§5.2 #2 普通字符串上限内的合理值） */
const MAX_USERNAME_LEN = 256;

/**
 * Node 全局 fetch 接受的 dispatcher 类型。
 * 取自 RequestInit 自身，而不是 `import('undici').Dispatcher`：@types/node 走的是 undici-types，
 * 与 undici 包自带的 types/ 是两套定义（dispatch handler 的 onBodySent 签名已漂移），
 * 混用会得到 `Dispatcher & Dispatcher` 这种无法满足的交叉类型。
 */
type NodeDispatcher = NonNullable<RequestInit['dispatcher']>;

export interface ProxyConfig {
  /** 代理地址（http://host:port，不含凭据） */
  url: string;
  username: string;
  /** 明文密码（已解密；无认证时为空串） */
  password: string;
}

let configCache: { at: number; config: ProxyConfig | null } | null = null;
let agentCache: { key: string; agent: NodeDispatcher } | null = null;

/** 读取字符串设置（trim）；非字符串返回空串 */
function readText(map: Record<string, unknown>, key: string): string {
  const value = map[key];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 读取原样字符串设置（不 trim）。
 * 密码必须原样读取：首尾空格属于密码的一部分，trim 会造成「密码填对了却认证失败」。
 */
function readRaw(map: Record<string, unknown>, key: string): string {
  const value = map[key];
  return typeof value === 'string' ? value : '';
}

/** 读取端口设置：仅接受 1-65535 的合法值（数字或数字字符串），非法返回 null */
function readPort(map: Record<string, unknown>): number | null {
  const raw = map[SettingKeys.PROXY_PORT];
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed)) return null;
  const port = Math.round(parsed);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * 从 settings 键解析代理配置。
 * 返回 null 表示「不启用代理」——包括开关关闭、配置不完整、读取失败等情况。
 * 唯一的例外是密码解密失败：那说明配置本身是坏的（系统密钥变更），静默降级为无密码只会
 * 让用户面对一个莫名其妙的 407，因此显式抛错。
 */
/**
 * 设置 map → 规范代理配置（纯函数，导出供单测覆盖校验规则）。
 * 存储读取路径与「测试连接」入参共用本函数，保证两处的合法性判定绝不会漂移。
 * 返回 null 表示「不启用代理」；抛错表示配置本身是坏的（如密码密文解不开）。
 */
export function toProxyConfig(map: Record<string, unknown>): ProxyConfig | null {
  // 开关必须显式为 true（旧数据 / 缺失字段一律视为未启用，与设置页默认值一致）
  if (map[SettingKeys.PROXY_ENABLED] !== true) return null;

  const host = readText(map, SettingKeys.PROXY_HOST);
  const port = readPort(map);
  if (!host || host.length > MAX_HOST_LEN || !HOST_RE.test(host) || port === null) return null;

  const username = readText(map, SettingKeys.PROXY_USERNAME);
  const storedPassword = readRaw(map, SettingKeys.PROXY_PASSWORD);
  let password = '';
  if (storedPassword) {
    try {
      password = resolveSecret(storedPassword);
    } catch {
      // 不把 resolveSecret 的「连接密码」文案透出去：这里的上下文是代理密码
      throw new Error('代理密码解密失败（系统密钥已变更？），请在设置中重新填写代理密码');
    }
  }

  return { url: `http://${host}:${port}`, username, password };
}

/** 从存储读取并解析代理配置（结果由 loadProxyConfig 缓存） */
async function parseProxyConfig(): Promise<ProxyConfig | null> {
  let raw: unknown;
  try {
    raw = await readStoreValue(SETTINGS_KEY);
  } catch (error) {
    console.error('[proxy] 读取代理配置失败，本次按未启用代理处理:', messageOf(error));
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const config = toProxyConfig(raw as Record<string, unknown>);
  // 仅在「开关开着但配置不完整」时告警：开关关闭属正常状态，不该刷日志
  if (!config && (raw as Record<string, unknown>)[SettingKeys.PROXY_ENABLED] === true) {
    console.error('[proxy] 代理配置不完整或不合法（host/port），本次按未启用代理处理');
  }
  return config;
}

/** 读取代理配置（带短 TTL 缓存） */
async function loadProxyConfig(): Promise<ProxyConfig | null> {
  const now = Date.now();
  if (configCache && now - configCache.at < CACHE_TTL_MS) return configCache.config;
  const config = await parseProxyConfig();
  configCache = { at: now, config };
  return config;
}

/** 代理 URI：凭据走 userinfo，undici 据此自动附加 Proxy-Authorization 头（导出供单测覆盖编码规则） */
export function proxyUri(config: ProxyConfig): string {
  if (!config.username && !config.password) return config.url;
  const { protocol, host } = new URL(config.url);
  const auth = `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password)}`;
  return `${protocol}//${auth}@${host}`;
}

/** 用给定配置构造 dispatcher（不进缓存：连通性测试用它建一次性实例，用完即关） */
function createAgent(config: ProxyConfig): NodeDispatcher {
  // 延迟加载 undici：仅「启用代理」的场景才会加载该模块，不增加常规启动开销
  const { ProxyAgent } = lazyRequire<typeof import('undici')>('undici');
  // 断言仅用于跨过两套类型定义源的差异：undici 的 ProxyAgent 在运行时就是合法的 dispatcher
  return new ProxyAgent(proxyUri(config)) as unknown as NodeDispatcher;
}

/** 取得（或重建）该配置对应的 ProxyAgent；配置变化时关闭旧连接池，防泄漏 */
function agentFor(config: ProxyConfig): NodeDispatcher {
  // 缓存键含凭据：改密码必须重建（旧 agent 会把旧凭据发给代理）
  const key = `${config.url}|${config.username}|${config.password}`;
  if (agentCache?.key === key) return agentCache.agent;
  if (agentCache) void agentCache.agent.close().catch(() => undefined);
  const agent = createAgent(config);
  agentCache = { key, agent };
  return agent;
}

/**
 * 取得当前生效的代理 dispatcher，未启用代理返回 null。
 * 构造失败直接抛错而不是静默返回 null：用户开了代理却走了直连属于「以为受保护实际裸奔」，
 * 宁可让请求明确报错（错误信息会经 proxyFetch 的调用方返回给界面）。
 */
export async function getProxyDispatcher(): Promise<NodeDispatcher | null> {
  const config = await loadProxyConfig();
  if (!config) return null;
  return agentFor(config);
}

export interface ProxyFetchInit extends RequestInit {
  /** 跳过代理（如明确无需出网的本地回环请求） */
  bypassProxy?: boolean;
}

/**
 * 统一出网入口：主进程所有 HTTP(S) 请求都应经此函数，以继承代理配置。
 * 未启用代理时与直接调用 fetch 完全等价。
 */
export async function proxyFetch(input: string | URL, init?: ProxyFetchInit): Promise<Response> {
  const { bypassProxy = false, ...rest } = init ?? {};
  if (bypassProxy) return fetch(input, rest);
  // 调用方自带 dispatcher（如 MQ 管理 API 的 TLS 定制）：保留它的证书校验语义，不再叠加代理。
  // undici 不支持组合两个 dispatcher；「悄悄丢掉证书校验」比「这一条没走代理」危险得多，
  // 而 MQ 管理台通常就在内网、本就不该经代理绕路。
  if (rest.dispatcher) return fetch(input, rest);
  const dispatcher = await getProxyDispatcher();
  if (!dispatcher) return fetch(input, rest);
  // 仅在启用代理时附加 dispatcher：显式传 undefined 会覆盖 undici 的默认全局 dispatcher
  return fetch(input, { ...rest, dispatcher });
}

/** 失效配置与 agent 缓存（配置变更或关闭代理时调用） */
export function invalidateProxyCache(): void {
  configCache = null;
  // 关闭代理时旧 agent（keepAlive 连接池）必须关闭：agentFor 只在「启用代理且配置变化」时被调，
  // 不清理的话关掉开关后空闲 socket 句柄会常驻到进程退出
  if (agentCache) {
    void agentCache.agent.close().catch(() => undefined);
    agentCache = null;
  }
}

/** 连通性测试目标：npm registry 的 ping 端点（全球可达、响应极小、无需鉴权，且与应用其它出网目标同源） */
const TEST_URL = 'https://registry.npmjs.org/-/ping';
/** 测试超时：15 秒（含代理握手；比常规请求宽裕，代理链路首包可能偏慢） */
const TEST_TIMEOUT_MS = 15_000;

/** 测试入参 → 设置 map 形状（复用 toProxyConfig 的同一套解析与校验，避免两处规则漂移） */
function testInputToSettingsMap(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  // §5.2：类型 / 长度 / 范围逐项校验，不合预期直接拒绝（不猜测、不兜底）
  if (typeof o.enabled !== 'boolean') return null;
  if (typeof o.host !== 'string' || o.host.length > MAX_HOST_LEN) return null;
  if (typeof o.port !== 'number' || !Number.isFinite(o.port)) return null;
  if (typeof o.username !== 'string' || o.username.length > MAX_USERNAME_LEN) return null;
  if (typeof o.password !== 'string' || o.password.length > SECRET_MAX_CHARS) return null;
  return {
    [SettingKeys.PROXY_ENABLED]: o.enabled,
    [SettingKeys.PROXY_HOST]: o.host,
    [SettingKeys.PROXY_PORT]: o.port,
    [SettingKeys.PROXY_USERNAME]: o.username,
    [SettingKeys.PROXY_PASSWORD]: o.password
  };
}

/**
 * 测试代理配置的连通性（设置页「测试连接」）。
 * 入参为**待测配置**（ProxyTestInput）：不读存储也不写存储，测试本身零副作用。
 * 请求使用与真实出网相同的传输层（同一个 createAgent），
 * 因此 ok=true 等价于「这套配置真的能出网」，而不只是「格式填对了」。
 */
export async function testProxyConnectivity(input: unknown): Promise<ProxyTestResult> {
  const started = Date.now();
  let config: ProxyConfig | null;
  try {
    const map = testInputToSettingsMap(input);
    if (!map) {
      return {
        ok: false,
        proxyEnabled: false,
        proxyUrl: '',
        target: TEST_URL,
        durationMs: Date.now() - started,
        error: '测试参数不合法'
      };
    }
    config = toProxyConfig(map);
  } catch (error) {
    // 配置本身是坏的（如代理密码解密失败）：不必发请求，直接报告根因。
    // 能走到这里说明开关是开的，故 proxyEnabled 记为 true。
    return {
      ok: false,
      proxyEnabled: true,
      proxyUrl: '',
      target: TEST_URL,
      durationMs: Date.now() - started,
      error: messageOf(error)
    };
  }

  const proxyEnabled = config !== null;
  const proxyUrl = config?.url ?? '';
  // 一次性 dispatcher：测试必须用「传入的」这套参数，绝不能落到全局缓存 agent 上，
  // 否则测的是上一次生效的配置而不是用户眼前填的值
  const agent = config ? createAgent(config) : null;
  try {
    const response = await fetch(TEST_URL, {
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      ...(agent ? { dispatcher: agent } : {})
    });
    return {
      ok: response.ok,
      proxyEnabled,
      proxyUrl,
      target: TEST_URL,
      status: response.status,
      durationMs: Date.now() - started,
      error: response.ok ? undefined : `HTTP ${response.status} ${response.statusText}`
    };
  } catch (error) {
    return {
      ok: false,
      proxyEnabled,
      proxyUrl,
      target: TEST_URL,
      durationMs: Date.now() - started,
      error: messageOf(error)
    };
  } finally {
    if (agent) void agent.close().catch(() => undefined);
  }
}

let initialized = false;

/**
 * 初始化代理模块（须在 registerStoreHandlers 之后调用：依赖其写监听能力）。
 * 幂等，重复调用无副作用。
 */
export function initProxy(): void {
  if (initialized) return;
  initialized = true;
  onStoreWrite((key) => {
    if (key === SETTINGS_KEY) invalidateProxyCache();
  });
}
