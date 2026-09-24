import * as http from 'node:http';
import * as https from 'node:https';
import type { MqDestination } from '@shared/types';
import { mapWithLimit } from '@shared/utils';
import type { ResolvedTlsOptions } from '../../tls';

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

/** Jolokia 请求：POST JSON body（避免 mbean 名 URL 编码问题）+ Basic 认证，返回解析后的 JSON 对象 */
function jolokiaRequest(
  base: string,
  payload: unknown,
  auth: JolokiaAuth,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const url = new URL(base);
    // 支持 https 管理 API（adminSsl 配置）：按 URL 协议选择模块，避免明文传输凭据
    const transport = url.protocol === 'https:' ? https : http;
    // 请求选项：https.RequestOptions 兼容 http（其 extends http.RequestOptions）；
    // 校验策略由调用方按统一规则解析（未配置 = 放行自签名，对齐其余驱动；配置 CA 后转为严格校验），
    // 避免自签名管理控制台被迫退回 HTTP 明文传输凭据；http 请求忽略这些字段
    const options: https.RequestOptions = {
      method: 'POST',
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')}`,
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: timeoutMs,
      ...(auth.tls
        ? {
            rejectUnauthorized: auth.tls.rejectUnauthorized,
            ...(auth.tls.ca ? { ca: auth.tls.ca } : {}),
            ...(auth.tls.cert ? { cert: auth.tls.cert } : {}),
            ...(auth.tls.key ? { key: auth.tls.key } : {})
          }
        : {})
    };
    const req = transport.request(options, (res) => {
      const chunks: Buffer[] = [];
      let received = 0;
      res.on('data', (c: Buffer) => {
        // 响应字节上限：异常 broker 返回超大/恶意响应时防止内存膨胀（O(1) 累计）
        received += c.length;
        if (received > 1_048_576) {
          res.destroy();
          reject(new Error('管理 API 响应过大（超过 1MB）'));
          return;
        }
        chunks.push(c);
      });
      res.on('error', (err: Error) => reject(err));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          reject(new Error(`HTTP ${status}`));
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
            string,
            unknown
          >;
          resolve(parsed);
        } catch {
          reject(new Error('响应不是合法 JSON'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end(body);
  });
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
        lastError = error instanceof Error ? error.message : String(error);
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
    return { names: [], error: error instanceof Error ? error.message : String(error) };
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
    const err = error instanceof Error ? error.message : String(error);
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
