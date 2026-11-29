import type { MqDestination, MqMetricsGroup } from '@shared/types';
import { IpcError } from '@shared/ipcError';
import { mapWithLimit, messageOf } from '@shared/utils';
import { proxyFetch } from '../../../proxy';
import { tlsDispatcher, type ResolvedTlsOptions } from '../../security/tls';
import {
  compactGroups,
  formatBytes,
  formatCount,
  formatPercent,
  formatUptime,
  metric,
  numOf,
  strOf,
  uptimeSeconds,
  usageTone
} from './metrics';

/** Artemis 临时 topic 订阅队列名（UUID）：订阅断开即删，列表无意义，须过滤 */
const AMQ_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ActiveMQ broker 类型（管理 API 探测识别，决定 STOMP topic 前缀） */
export type AmqBrokerType = 'artemis' | 'classic';

/**
 * Jolokia 请求上下文（认证 + 可选 TLS 校验配置）。
 * 打包成一个对象而非继续追加位置参数：这些值总是成组使用，且调用点已达十余处，
 * 位置参数列表继续增长会让「漏传某一项」变成静默行为差异（如漏传 tls 就是悄悄改回严格校验）。
 */
export interface JolokiaAuth {
  user: string;
  pass: string;
  /** TLS 选项：管理 API 启用 HTTPS 时由调用方 resolveTlsOptions 解析后传入 */
  tls?: ResolvedTlsOptions;
}

// ── ActiveMQ 管理 API（Jolokia）列表探测 ─────────────────────────────
// STOMP 协议本身没有「列出队列」能力；ActiveMQ Classic 与 Artemis 均提供 HTTP 管理端点
// （Jolokia），这里按候选端点 + 候选 mbean 顺序探测并解析队列/主题列表。
// 探测失败不阻断收发：降级为手工输入队列名（附失败原因便于排查）。

/** Jolokia 响应体上限：异常 broker 返回超大/恶意响应时防止内存膨胀 */
const MAX_JOLOKIA_BYTES = 1_048_576;

/**
 * Jolokia 请求：POST JSON body（避免 mbean 名 URL 编码问题）+ Basic 认证，返回解析后的 JSON 对象。
 *
 * 出网统一经 proxyFetch（与 API / SSE / 驱动下载一致）。此前这里自建了一套 node:http(s) 客户端：
 * 既绕过了用户配置的代理，又只取 `url.pathname` 而丢掉 query（自定义 Jolokia 地址带参数时静默探测失败）。
 * TLS 装配改由 tlsDispatcher 统一提供，与 RabbitMQ Management API 共用同一份实现。
 */
async function jolokiaRequest(
  base: string,
  payload: unknown,
  auth: JolokiaAuth,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const body = JSON.stringify(payload);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await proxyFetch(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')}`
      },
      body,
      signal: controller.signal,
      // https 管理端点按连接配置的 TLS 策略装配（与其它驱动同一套判定）
      ...(auth.tls && base.startsWith('https:') ? { dispatcher: tlsDispatcher(auth.tls) } : {})
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) return {};
    // 流式累计读取：不先整包缓冲再判断大小，超限立刻中止
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > MAX_JOLOKIA_BYTES) {
        void reader.cancel();
        throw new Error('管理 API 响应过大（超过 1MB）');
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error('响应不是合法 JSON');
    }
  } catch (error) {
    if (controller.signal.aborted) throw new IpcError('timeout', 'Jolokia 请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Jolokia read 查询 */
function jolokiaRead(
  base: string,
  mbean: string,
  auth: JolokiaAuth,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return jolokiaRequest(base, { type: 'read', mbean }, auth, timeoutMs);
}

/** Jolokia exec 操作调用（createQueue / addQueue 等） */
export function jolokiaExec(
  base: string,
  mbean: string,
  operation: string,
  args: unknown[],
  auth: JolokiaAuth,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return jolokiaRequest(base, { type: 'exec', mbean, operation, arguments: args }, auth, timeoutMs);
}

/** 清洗 Jolokia error：取首行并限制长度，避免 Java 异常堆栈/内部路径泄露到用户可见文案 */
function cleanJolokiaError(err: string): string {
  const firstLine = err.split('\n')[0]?.trim() ?? '';
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
}

/** 数字属性转 number（Artemis MessageCount / Classic QueueSize 等） */
function toNum(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Jolokia search 枚举 Artemis 队列 mbean：mbean 名自带 queue="<name>" 与
 * routing-type="<anycast|multicast>"，是队列/主题类型的最准确来源。
 * 不能用 addresses 汇总（QueueNames/RoutingTypes）按索引判型：RoutingTypes 是 address 的
 * routing 集合（ANYCAST/MULTICAST/BOTH），与队列列表非一一对应，BOTH 时会把 ANYCAST
 * 队列误判为 MULTICAST 主题（2.44 实测：QueueNames=["t2"]、RoutingTypes=["MULTICAST","ANYCAST"]）。
 * 临时 MULTICAST 订阅队列（UUID 名）过滤；返回携带精确 mbean 名（read MessageCount /
 * deleteMessage 复用）；search 不可用（老版本/代理）时返回空走 read 兜底。
 */
async function searchArtemisQueues(
  endpoint: string,
  auth: JolokiaAuth
): Promise<Array<MqDestination & { mbean: string }>> {
  try {
    const payload = await jolokiaRequest(
      endpoint,
      {
        type: 'search',
        mbean: 'org.apache.activemq.artemis:*,component=addresses,subcomponent=queues'
      },
      auth,
      800
    );
    const names = payload?.value;
    if (!Array.isArray(names)) return [];
    const dests: Array<MqDestination & { mbean: string }> = [];
    for (const n of names) {
      if (typeof n !== 'string') continue;
      const queue = /queue="([^"]*)"/.exec(n)?.[1];
      const rt = /routing-type="(anycast|multicast)"/i.exec(n)?.[1];
      if (!queue || !rt) continue;
      if (AMQ_UUID_RE.test(queue)) continue; // 临时 topic 订阅队列，无意义
      dests.push({ name: queue, type: rt === 'multicast' ? 'topic' : 'queue', mbean: n });
    }
    return dests;
  } catch {
    return []; // search 不可用：由 read 兜底
  }
}

/** 解析单个队列/主题对象属性（Artemis QueueControl / addresses 组件 / Classic QueueViewMBean） */
function collectJolokiaAttrs(a: Record<string, unknown>, dests: MqDestination[]): void {
  // Classic broker 属性形态：Queues / Topics 为名字数组
  if (Array.isArray(a.Queues)) {
    for (const n of a.Queues) if (typeof n === 'string') dests.push({ name: n, type: 'queue' });
  }
  if (Array.isArray(a.Topics)) {
    for (const n of a.Topics) if (typeof n === 'string') dests.push({ name: n, type: 'topic' });
  }
  if (Array.isArray(a.Queues) || Array.isArray(a.Topics)) return;
  // Artemis addresses 组件兜底形态：QueueNames 为队列名列表；RoutingTypes 是 address 的
  // routing 集合（ANYCAST/MULTICAST/BOTH），与队列列表**非一一对应**——2.44 实测 BOTH 时
  // 按索引匹配会把 ANYCAST 队列误判为 MULTICAST 主题。仅当集合唯一时类型可信，否则保守
  // 按队列；准确类型由 probeJolokia 的 Jolokia search（mbean 名自带 routing-type）保证。
  if (Array.isArray(a.QueueNames)) {
    const types = Array.isArray(a.RoutingTypes) ? a.RoutingTypes : [];
    const onlyType = types.length === 1 && typeof types[0] === 'string' ? String(types[0]) : '';
    for (const n of a.QueueNames) {
      if (typeof n !== 'string') continue;
      if (AMQ_UUID_RE.test(n)) continue; // 临时 topic 订阅队列（UUID 名），无意义
      dests.push({ name: n, type: onlyType === 'MULTICAST' ? 'topic' : 'queue' });
    }
    return;
  }
  // 单队列组件形态：Artemis 有 RoutingType（ANYCAST=队列 / MULTICAST=主题），Classic 用 QueueSize
  const name = typeof a.Name === 'string' ? a.Name : undefined;
  if (!name) return;
  if (typeof a.RoutingType === 'string') {
    dests.push({
      name,
      type: a.RoutingType === 'MULTICAST' ? 'topic' : 'queue',
      messageCount: toNum(a.MessageCount),
      consumerCount: toNum(a.ConsumerCount)
    });
  } else {
    dests.push({
      name,
      type: 'queue',
      messageCount: toNum(a.QueueSize) ?? toNum(a.MessageCount),
      consumerCount: toNum(a.ConsumerCount)
    });
  }
}

/** 从 Jolokia read 响应的 value 收集队列/主题（兼容 {mbean: attrs} 映射与直接 attrs 两种形态） */
function collectJolokiaValue(value: unknown, dests: MqDestination[]): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(v)) {
      // 顶层属性数组（Classic 单 broker 通配直接返回 attrs）：按 key 区分队列/主题
      const isTopics = key.toLowerCase() === 'topics';
      for (const n of v) {
        if (typeof n === 'string') dests.push({ name: n, type: isTopics ? 'topic' : 'queue' });
      }
    } else if (v && typeof v === 'object') {
      collectJolokiaAttrs(v as Record<string, unknown>, dests);
    }
  }
}

/** 去重（不同 mbean 或 broker 重复返回同一目的地） */
function dedupeDests(dests: MqDestination[]): MqDestination[] {
  const seen = new Set<string>();
  return dests.filter((d) => {
    const key = `${d.type}:${d.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 探测结果（Jolokia 探测返回：队列/主题列表 + 失败原因 + broker 类型） */
export interface ProbeResult {
  destinations: MqDestination[];
  reason: string;
  brokerType?: AmqBrokerType;
}

// ── Jolokia 探测结果缓存 ─────────────────────────────────────────────
// tail/publish 的 ensureQueueExists 每次调用都全量重探（4 端点 × 多 MBean 最坏 ~8s），
// 叠加临时 STOMP 连接（5s）与等待窗口（3s）会撞 withMqTimeout 10s 兜底，合法操作稳定超时。
// 按连接维度（host:port:user:管理端口形态）缓存探测结果（brokerType + 队列集），TTL 60s：
// - 未过期 → 直接返回缓存（tail/publish 零开销）
// - 已过期 → 返回陈旧结果 + 后台异步刷新（缓存失效时降级，不阻塞收发）
// - 首次（无缓存）→ 同步探测一次并写入缓存（冷启动一次性开销）
const PROBE_TTL_MS = 60_000;
/** 缓存条目上限：连接配置多次增删改后防 Map 无限增长，超限先清过期项再淘汰最旧 */
const PROBE_CACHE_MAX = 64;
interface ProbeCacheEntry {
  result: ProbeResult;
  expiresAt: number;
  refreshing: boolean;
}
const probeCache = new Map<string, ProbeCacheEntry>();

function probeCacheKey(
  host: string,
  port: number,
  user: string,
  customPath: string | undefined,
  adminSsl: boolean | undefined
): string {
  return `${host}:${port}:${user}:${adminSsl ? 'ssl' : 'plain'}:${customPath ?? ''}`;
}

function probeCacheSet(key: string, result: ProbeResult): void {
  if (probeCache.size >= PROBE_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of probeCache) {
      if (v.expiresAt <= now) probeCache.delete(k);
    }
    if (probeCache.size >= PROBE_CACHE_MAX) {
      const oldest = probeCache.keys().next().value;
      if (oldest !== undefined) probeCache.delete(oldest);
    }
  }
  probeCache.set(key, { result, expiresAt: Date.now() + PROBE_TTL_MS, refreshing: false });
}

/** 并发池：限制同时进行的异步任务数（复用 shared/mapWithLimit，与 drivers/install.ts 同源）。
 *  上千队列时若一次性 Promise.all 会同时发起上千个 HTTP 连接，打爆 broker/本机连接数 */
const PROBE_CONCURRENCY = 6;

/** 探测 ActiveMQ 管理 API：返回队列/主题列表与失败原因（探测全部失败时列表为空）。
 *  customPath 提供时只探测该 Jolokia 路径（用户自定义部署兜底），否则按部署形态自动探测常见端点 */
async function doProbe(
  host: string,
  port: number,
  auth: JolokiaAuth,
  customPath?: string,
  adminSsl?: boolean
): Promise<ProbeResult> {
  // https 管理 API（adminSsl 配置）：凭据不再明文传输
  const base = `${adminSsl ? 'https' : 'http'}://${host}:${port}`;
  // Artemis mbean 变体（Jolokia 内部查询，HTTP 恒 200、错误在 JSON.status 里表达）：
  // 2.44+/3.x 队列组件为 component=addresses + subcomponent=queues（含 routing-type 区分队列/主题）；
  // 旧版为 component=queues；addresses 组件（QueueNames/RoutingTypes 汇总）多版本通用兜底。
  const artemisMbeans = [
    'org.apache.activemq.artemis:address="*",broker="*",component=addresses,queue="*",subcomponent=queues',
    'org.apache.activemq.artemis:broker="*",component=queues,queue="*"',
    'org.apache.activemq.artemis:broker=*,component=queues,queue=*',
    'org.apache.activemq.artemis:broker="*",component=addresses,address="*"'
  ];
  // Classic 队列组件 / broker 属性
  const classicMbeans = [
    'org.apache.activemq:type=Broker,brokerName=*,destinationType=Queue,destinationName=*',
    'org.apache.activemq:type=Broker,brokerName=*'
  ];
  const artemisSet = new Set(artemisMbeans);
  const classicSet = new Set(classicMbeans);
  // 候选端点按部署形态覆盖：Artemis 新版 /console/jolokia → 旧版 /jolokia →
  // Classic /api/jolokia → Hawtio 嵌入式 /hawtio/jolokia
  const probes: Array<{ endpoint: string; mbeans: string[] }> = customPath
    ? [
        // 自定义路径：同一路径按 broker 类型依次尝试全部 mbean
        { endpoint: `${base}${customPath}`, mbeans: [...artemisMbeans, ...classicMbeans] }
      ]
    : [
        { endpoint: `${base}/console/jolokia`, mbeans: artemisMbeans },
        { endpoint: `${base}/jolokia`, mbeans: artemisMbeans },
        { endpoint: `${base}/api/jolokia`, mbeans: classicMbeans },
        { endpoint: `${base}/hawtio/jolokia`, mbeans: classicMbeans }
      ];
  let lastError = '未探测到可用的管理 API';
  // 记录每个端点/ mbean 的实际结果：仅保留最后一个失败会掩盖「401 认证失败 / Jolokia 内部错误」等关键信息
  const results: string[] = [];
  // 命中的 broker 类型：read 返回 value 即确认 mbean 存在，无论队列是否为空都记录
  // （空 broker 场景下 topic 前缀也能正确选择 Artemis jms.topic. / Classic /topic/）
  let hitBrokerType: AmqBrokerType | undefined;
  // 单请求超时 0.8s：10 个探测（3+3+2+2）最坏 8s，留足余量不触发 10s 外层兜底
  for (const { endpoint, mbeans } of probes) {
    // Artemis 端点：优先 Jolokia search 枚举队列 mbean（mbean 名自带 routing-type，
    // 类型最准确——addresses 汇总的 RoutingTypes 是集合，BOTH 时会误判，见 searchArtemisQueues）
    if (artemisSet.has(mbeans[0])) {
      const searchDests = await searchArtemisQueues(endpoint, auth);
      if (searchDests.length > 0) {
        // 并行补队列消息数（search 只拿名字/类型；read MessageCount 为队列级准确值），
        // 单队列失败不影响整体列表；并发池限 6，上千队列时避免同时发起上千个 HTTP
        const withCounts = await mapWithLimit(searchDests, PROBE_CONCURRENCY, async (d) => {
          try {
            const payload = await jolokiaRead(endpoint, d.mbean, auth, 800);
            const mc = toNum((payload?.value as Record<string, unknown> | undefined)?.MessageCount);
            return mc === undefined ? d : { ...d, messageCount: mc };
          } catch {
            return d;
          }
        });
        return {
          destinations: dedupeDests(withCounts),
          reason: '',
          brokerType: 'artemis'
        };
      }
    }
    for (const mbean of mbeans) {
      let payload: Record<string, unknown> | null | undefined;
      try {
        payload = await jolokiaRead(endpoint, mbean, auth, 800);
      } catch (error) {
        lastError = messageOf(error);
        results.push(`${endpoint.replace(base, '')}=${lastError}`);
        continue; // 端点/mbean 不可达或不匹配，换下一个候选
      }
      const value = payload?.value;
      if (value === undefined || value === null) {
        // 透出 Jolokia 内部错误（如 mbean 未注册 → status=404 + error 堆栈），
        // 否则「结构无法识别」会把真实原因吞掉，无法定位
        const jStatus = payload?.status;
        const jError = payload?.error;
        if (jStatus !== undefined && jStatus !== null && String(jStatus) !== '200') {
          lastError = `Jolokia status=${String(jStatus)}${
            typeof jError === 'string' && jError ? `：${cleanJolokiaError(jError)}` : ''
          }`;
          results.push(`${endpoint.replace(base, '')}=${lastError}`);
          continue;
        }
        lastError = '管理 API 响应结构无法识别';
        // 响应原文摘要（截断）：区分「登录拦截 JSON」「空对象」「非 Jolokia 端点」等真实形态
        results.push(
          `${endpoint.replace(base, '')}=结构无法识别(${JSON.stringify(payload).slice(0, 140)})`
        );
        continue;
      }
      const dests: MqDestination[] = [];
      // 记录命中的 broker 类型：tail/publish 的 STOMP topic 前缀按此选择
      if (!hitBrokerType) {
        hitBrokerType = artemisSet.has(mbean)
          ? 'artemis'
          : classicSet.has(mbean)
            ? 'classic'
            : undefined;
      }
      collectJolokiaValue(value, dests);
      if (dests.length > 0) {
        return { destinations: dedupeDests(dests), reason: '', brokerType: hitBrokerType };
      }
      lastError = '管理 API 可用但未返回任何队列';
      results.push(`${endpoint.replace(base, '')}=无队列`);
    }
  }
  // 401/403 说明端点存在但账号无管理权限（Artemis 需 artemis-management 角色），优先提示认证问题
  const authHit = results.find((r) => r.includes('HTTP 401') || r.includes('HTTP 403'));
  const detail = `（探测结果：${results.join('；')}）`;
  const reason = authHit
    ? `管理 API 需要认证（${authHit}）：请确认连接账号有管理权限（Artemis 需授予管理角色）${detail}`
    : `${lastError}${detail}`;
  console.warn(`[mq] ActiveMQ 管理 API 探测失败（${host}:${port}）：${reason}`);
  return { destinations: [], reason, brokerType: hitBrokerType };
}

/**
 * 带缓存的 Jolokia 探测（doProbe 的缓存包装）：
 * - opts.force（listDestinations 用户主动刷新）→ 强制同步重探并更新缓存
 * - 缓存未过期 → 直接返回（tail/publish 高频调用零开销）
 * - 缓存已过期 → 返回陈旧结果并后台异步刷新（单飞防并发重复刷新；不阻塞收发）
 * - 无缓存 → 同步探测一次（冷启动一次性开销），写入缓存
 */
export async function probeJolokia(
  host: string,
  port: number,
  auth: JolokiaAuth,
  customPath?: string,
  adminSsl?: boolean,
  opts?: { force?: boolean }
): Promise<ProbeResult> {
  const key = probeCacheKey(host, port, auth.user, customPath, adminSsl);
  if (opts?.force) {
    const result = await doProbe(host, port, auth, customPath, adminSsl);
    probeCacheSet(key, result);
    return result;
  }
  const cached = probeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  if (cached) {
    // 已过期：返回陈旧结果并触发后台刷新，下次调用取新结果（缓存失效降级，不阻塞收发）
    if (!cached.refreshing) {
      cached.refreshing = true;
      void doProbe(host, port, auth, customPath, adminSsl)
        .then((result) => probeCacheSet(key, result))
        .catch(() => {
          // 刷新失败（doProbe 内部兜底，正常不抛）：保留陈旧结果，下次过期后再试
          const entry = probeCache.get(key);
          if (entry) entry.refreshing = false;
        });
    }
    return cached.result;
  }
  // 首次：同步探测（冷启动一次性开销），写入缓存
  const result = await doProbe(host, port, auth, customPath, adminSsl);
  probeCacheSet(key, result);
  return result;
}

/** Jolokia search：解析匹配 pattern 的 MBean 精确对象名数组。
 *  Jolokia 的 exec 不支持通配符对象名（会报 InstanceNotFoundException），必须先 search 拿到精确名；
 *  返回 { names, error } 便于透出认证失败 / 端点不存在等真实原因。 */
export async function jolokiaSearch(
  base: string,
  pattern: string,
  auth: JolokiaAuth,
  timeoutMs: number
): Promise<{ names: string[]; error?: string }> {
  try {
    const payload = await jolokiaRequest(base, { type: 'search', mbean: pattern }, auth, timeoutMs);
    const value = payload?.value;
    if (!Array.isArray(value)) {
      const status = Number(payload?.status);
      const jError = typeof payload?.error === 'string' ? payload.error : '';
      return {
        names: [],
        error: `search status=${status}${jError ? `：${cleanJolokiaError(jError)}` : ''}`
      };
    }
    return { names: value.filter((v): v is string => typeof v === 'string') };
  } catch (error) {
    return { names: [], error: messageOf(error) };
  }
}

/** 单次 Jolokia exec 尝试：成功返回 true；失败把诊断写入 results（队列已存在直接抛友好错误） */
export async function jolokiaExecOnce(
  endpoint: string,
  mbean: string,
  operation: string,
  args: unknown[],
  auth: JolokiaAuth,
  results: string[],
  label: string,
  name: string
): Promise<boolean> {
  const opLabel = operation.replace(/\(.*\)/, '');
  let payload: Record<string, unknown> | null | undefined;
  try {
    payload = await jolokiaExec(endpoint, mbean, operation, args, auth, 1_500);
  } catch (error) {
    const err = messageOf(error);
    results.push(`${label}:${opLabel}=${err}`);
    return false;
  }
  const status = Number(payload?.status);
  const jError = typeof payload?.error === 'string' ? payload.error : '';
  if (status >= 200 && status < 300) return true; // 执行成功（创建/删除/清空/removeMessage 通用）
  // 队列已存在：友好提示而非底层异常堆栈
  if (/already exists|exists already|already registered/i.test(jError)) {
    throw new Error(`队列 ${name} 已存在`);
  }
  // 主文案用清洗后的首行（剥离堆栈）；响应原文摘要保留截断诊断信息
  const cleaned = jError ? cleanJolokiaError(jError) : '';
  const raw = JSON.stringify(payload).slice(0, 140);
  results.push(
    `${label}:${opLabel}=Jolokia status=${status}${cleaned ? `：${cleaned}` : ''}（${raw}）`
  );
  return false;
}

// ── broker 级监控指标（Jolokia read） ────────────────────────────────
// Artemis 与 Classic 的 broker mbean 属性名不同，这里按端点顺序分别尝试：
// Artemis 的 /console/jolokia、/jolokia 在前，Classic 的 /api/jolokia、/hawtio/jolokia 在后。
// 读属性时显式给 attribute 列表——不带列表会返回 broker 的全部属性（含大量无关项）。

/** Artemis broker mbean 关注属性（缺失的字段自动跳过，不同版本有增删） */
const ARTEMIS_BROKER_ATTRS = [
  'Version',
  'NodeID',
  'Uptime',
  'JournalType',
  'ConnectionCount',
  'TotalConnectionCount',
  'TotalConsumerCount',
  'TotalProducerCount',
  'TotalMessageCount',
  'TotalMessagesAdded',
  'TotalMessagesAcknowledged',
  'TotalMessagesExpired',
  'AddressMemoryUsage',
  'AddressMemoryUsagePercentage'
];

/** ActiveMQ Classic broker mbean 关注属性 */
const CLASSIC_BROKER_ATTRS = [
  'BrokerVersion',
  'BrokerId',
  'Uptime',
  'ConnectionCount',
  'ConsumerCount',
  'ProducerCount',
  'TotalEnqueueCount',
  'TotalDequeueCount',
  'MemoryPercentUsage',
  'StorePercentUsage',
  'TempPercentUsage'
];

/**
 * Artemis 与 Classic 的 broker mbean `Uptime` 都是毫秒（实现均为
 * System.currentTimeMillis() - startTime），换算逻辑统一在 metrics.uptimeSeconds
 * （RabbitMQ 的 /api/nodes 同口径，别再各处重写）。
 */
/** Artemis broker 属性 → 指标分组 */
function artemisGroups(value: Record<string, unknown> | undefined): MqMetricsGroup[] {
  if (!value) return [];
  const memPct = numOf(value, 'AddressMemoryUsagePercentage');
  return [
    {
      title: '概览',
      metrics: [
        metric('版本', strOf(value, 'Version') ?? '—'),
        metric('节点 ID', strOf(value, 'NodeID') ?? '—'),
        metric('日志类型', strOf(value, 'JournalType') ?? '—'),
        metric('运行时长', formatUptime(uptimeSeconds(numOf(value, 'Uptime'))))
      ]
    },
    {
      title: '连接与端点',
      metrics: [
        metric('当前连接', formatCount(numOf(value, 'ConnectionCount'))),
        metric('累计连接', formatCount(numOf(value, 'TotalConnectionCount'))),
        metric('消费者', formatCount(numOf(value, 'TotalConsumerCount'))),
        metric('生产者', formatCount(numOf(value, 'TotalProducerCount')))
      ]
    },
    {
      title: '消息',
      metrics: [
        metric('当前消息', formatCount(numOf(value, 'TotalMessageCount')), {
          hint: 'broker 内全部地址的消息总数'
        }),
        metric('累计入队', formatCount(numOf(value, 'TotalMessagesAdded'))),
        metric('累计出队', formatCount(numOf(value, 'TotalMessagesAcknowledged'))),
        metric('累计过期', formatCount(numOf(value, 'TotalMessagesExpired')), {
          hint: '因过期被丢弃的消息（持续增长请检查消息 TTL）'
        })
      ]
    },
    {
      title: '资源',
      metrics: [
        metric('地址内存', formatBytes(numOf(value, 'AddressMemoryUsage'))),
        metric('内存占用', formatPercent(memPct), { tone: usageTone(memPct) })
      ]
    }
  ];
}

/** Classic broker 属性 → 指标分组 */
function classicGroups(value: Record<string, unknown> | undefined): MqMetricsGroup[] {
  if (!value) return [];
  const memPct = numOf(value, 'MemoryPercentUsage');
  const storePct = numOf(value, 'StorePercentUsage');
  const tempPct = numOf(value, 'TempPercentUsage');
  return [
    {
      title: '概览',
      metrics: [
        metric('版本', strOf(value, 'BrokerVersion') ?? '—'),
        metric('Broker ID', strOf(value, 'BrokerId') ?? '—'),
        metric('运行时长', formatUptime(uptimeSeconds(numOf(value, 'Uptime'))))
      ]
    },
    {
      title: '连接与端点',
      metrics: [
        metric('当前连接', formatCount(numOf(value, 'ConnectionCount'))),
        metric('消费者', formatCount(numOf(value, 'ConsumerCount'))),
        metric('生产者', formatCount(numOf(value, 'ProducerCount')))
      ]
    },
    {
      title: '消息',
      metrics: [
        metric('累计入队', formatCount(numOf(value, 'TotalEnqueueCount'))),
        metric('累计出队', formatCount(numOf(value, 'TotalDequeueCount')))
      ]
    },
    {
      title: '资源',
      metrics: [
        metric('内存占用', formatPercent(memPct), { tone: usageTone(memPct) }),
        metric('存储占用', formatPercent(storePct), { tone: usageTone(storePct) }),
        metric('临时存储', formatPercent(tempPct), { tone: usageTone(tempPct) })
      ]
    }
  ];
}

/**
 * read 结果形态归一。
 *
 * Jolokia 对**通配** mbean（`broker="*"`）返回 `{ "<对象名>": { 属性… } }` 的映射，
 * 而非直接返回属性对象；单 broker 命中时两种形态都可能出现（doProbe 的
 * collectJolokiaValue 同样是双形态兼容）。这里取「属性最齐全的第一条」：
 * 多 broker 集群取首个节点展示，比整块显示「—」有用。
 */
export function unwrapMbeanValue(
  value: unknown,
  attrs: string[]
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const flat = value as Record<string, unknown>;
  // 形态一：直接是属性对象（至少命中一个关注属性）
  if (attrs.some((a) => a in flat)) return flat;
  // 形态二：{ mbean 名: 属性对象 } 映射
  let best: Record<string, unknown> | undefined;
  let bestHit = 0;
  for (const v of Object.values(flat)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const hit = attrs.filter((a) => a in (v as Record<string, unknown>)).length;
    if (hit > bestHit) {
      best = v as Record<string, unknown>;
      bestHit = hit;
    }
  }
  return best;
}

/** 指标采集候选端点（Artemis / Classic 的 mbean 与属性表不同，靠端点 + mbean 区分） */
interface BrokerMetricCandidate {
  endpoint: string;
  mbean: string;
  attrs: string[];
  groups: (v: Record<string, unknown> | undefined) => MqMetricsGroup[];
}

/**
 * 按管理端点缓存「上次命中的候选」（key = scheme://host:port + 自定义路径）。
 *
 * 没有缓存时每次刷新都要从 /console/jolokia 起串行试，每个候选 1.2s 超时——
 * 探测失败的类型（如 Classic 部署在 /api/jolokia）每次刷新固定等 2.4s 才出结果。
 * 命中过的端点一定是这个 broker 的答案，优先试它；一旦失败立即回落到全量探测，
 * 因此 broker 换成另一种实现（或改了路径）不会把缓存变成永久性错误。
 */
const metricCandidateCache = new Map<string, BrokerMetricCandidate>();
/** 缓存条目上限：按 host:port 唯一，几十条足够覆盖真实使用，超出按插入序淘汰 */
const METRIC_CACHE_MAX = 32;

/** 把命中候选记入缓存（LRU：重插到末尾，超上限删最旧） */
function rememberMetricCandidate(key: string, candidate: BrokerMetricCandidate): void {
  metricCandidateCache.delete(key);
  metricCandidateCache.set(key, candidate);
  while (metricCandidateCache.size > METRIC_CACHE_MAX) {
    const oldest = metricCandidateCache.keys().next();
    if (oldest.done) break;
    metricCandidateCache.delete(oldest.value);
  }
}

/** 构造候选端点表（自定义路径只有一条端点，两种 broker 实现共用该路径） */
function brokerMetricCandidates(base: string, customPath?: string): BrokerMetricCandidate[] {
  if (customPath) {
    return [
      {
        endpoint: `${base}${customPath}`,
        mbean: 'org.apache.activemq.artemis:broker="*"',
        attrs: ARTEMIS_BROKER_ATTRS,
        groups: artemisGroups
      },
      {
        endpoint: `${base}${customPath}`,
        mbean: 'org.apache.activemq:type=Broker,brokerName=*',
        attrs: CLASSIC_BROKER_ATTRS,
        groups: classicGroups
      }
    ];
  }
  return [
    {
      endpoint: `${base}/console/jolokia`,
      mbean: 'org.apache.activemq.artemis:broker="*"',
      attrs: ARTEMIS_BROKER_ATTRS,
      groups: artemisGroups
    },
    {
      endpoint: `${base}/jolokia`,
      mbean: 'org.apache.activemq.artemis:broker="*"',
      attrs: ARTEMIS_BROKER_ATTRS,
      groups: artemisGroups
    },
    {
      endpoint: `${base}/api/jolokia`,
      mbean: 'org.apache.activemq:type=Broker,brokerName=*',
      attrs: CLASSIC_BROKER_ATTRS,
      groups: classicGroups
    },
    {
      endpoint: `${base}/hawtio/jolokia`,
      mbean: 'org.apache.activemq:type=Broker,brokerName=*',
      attrs: CLASSIC_BROKER_ATTRS,
      groups: classicGroups
    }
  ];
}

/**
 * 采集 ActiveMQ broker 指标（Artemis 优先，未命中回落 Classic）。
 * 与管理 API 探测共用同一套端点约定与认证；探测全部失败时抛出最后一次错误原因。
 */
export async function jolokiaBrokerMetrics(
  host: string,
  port: number,
  auth: JolokiaAuth,
  customPath?: string,
  adminSsl?: boolean
): Promise<MqMetricsGroup[]> {
  const base = `${adminSsl ? 'https' : 'http'}://${host}:${port}`;
  const cacheKey = `${base}${customPath ?? ''}`;
  const all = brokerMetricCandidates(base, customPath);
  const cached = metricCandidateCache.get(cacheKey);
  // 已确认端点优先；其余候选按原顺序兜底（缓存失效时行为与未缓存时完全一致）
  const candidates = cached
    ? [cached, ...all.filter((c) => c.endpoint !== cached.endpoint || c.mbean !== cached.mbean)]
    : all;

  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const payload = await jolokiaRequest(
        candidate.endpoint,
        { type: 'read', mbean: candidate.mbean, attribute: candidate.attrs },
        auth,
        1_200
      );
      const status = Number(payload?.status);
      if (status >= 400 || typeof payload?.error === 'string') {
        const jError = typeof payload?.error === 'string' ? payload.error : '';
        failures.push(`${candidate.endpoint}: ${cleanJolokiaError(jError) || `status=${status}`}`);
        continue;
      }
      const value = unwrapMbeanValue(payload?.value, candidate.attrs);
      // 用 compactGroups 判定命中：属性全为空（端点对但不是这个 broker 实现）时
      // 必须继续尝试下一候选，而不是返回一屏「—」把 Classic 的兜底机会吞掉
      const groups = compactGroups(candidate.groups(value));
      if (groups.length > 0) {
        rememberMetricCandidate(cacheKey, candidate);
        return groups;
      }
      failures.push(`${candidate.endpoint}: 返回属性不匹配`);
    } catch (error) {
      failures.push(`${candidate.endpoint}: ${messageOf(error)}`);
    }
  }
  throw new Error(
    `无法读取 broker 指标：${failures[failures.length - 1] ?? '未探测到可用的管理 API（请检查管理端口与 Jolokia 路径）'}`
  );
}
