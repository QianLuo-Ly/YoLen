import type { MqConnectionConfig, MqDestination, MqMessage } from '@shared/types';
import * as http from 'node:http';
import * as https from 'node:https';
import {
  detectFormat,
  loadMqDriver,
  resolveSecret,
  TAIL_TIMEOUT_MS,
  TAIL_QUIET_WINDOW_MS,
  type MqDriver
} from './util';

/** Artemis 临时 topic 订阅队列名（UUID）：订阅断开即删，列表无意义，须过滤 */
const AMQ_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** STOMP 帧注入防护：destination / header 值含 \r \n \0 会破坏帧结构（伪造 header/命令），一律拒绝 */
const STOMP_CTRL_RE = /[\r\n\0]/;

/** stompit 最小类型（无官方类型包，结构类型足够；纯 TCP STOMP，兼容 ActiveMQ Classic 与 Artemis） */
interface StompitMessage extends NodeJS.ReadableStream {
  headers?: Record<string, string>;
  ack(): void;
}
interface StompitClient {
  subscribe(
    headers: { destination: string; ack?: string },
    callback: (err: Error | null, message: StompitMessage) => void
  ): { unsubscribe(): void };
  /** 发送完整消息（内部 frame.write + end，SEND 帧才会真正发出；send() 只建帧不发送） */
  sendString(
    headers: Record<string, string>,
    body: string,
    options?: unknown,
    callback?: (err: Error | null) => void
  ): void;
  disconnect(callback?: (err: Error | null) => void): void;
  /** 强制销毁底层连接（stompit Socket.destroy）：不等待 RECEIPT，用于断开超时兜底 */
  destroy?(): void;
  /** 事件注册（broker 断开/心跳超时时 stompit 会 emit('error')，必须监听避免 uncaughtException） */
  on(event: 'error', listener: (err: Error) => void): this;
  removeListener(event: 'error', listener: (err: Error) => void): this;
}
interface StompitModule {
  connect(
    options: {
      host: string;
      port: number;
      connectHeaders: Record<string, string>;
      ssl?: unknown;
      /** TCP 连接阶段超时（stompit 有效选项，默认 3000ms；网络黑洞时避免永久挂起） */
      timeout?: number;
    },
    callback: (err: Error | null, client?: StompitClient) => void
  ): void;
}
// ── ActiveMQ 管理 API（Jolokia）列表探测 ─────────────────────────────
// STOMP 协议本身没有「列出队列」能力；ActiveMQ Classic 与 Artemis 均提供 HTTP 管理端点
// （Jolokia），这里按候选端点 + 候选 mbean 顺序探测并解析队列/主题列表。
// 探测失败不阻断收发：降级为手工输入队列名（附失败原因便于排查）。

/** Jolokia 请求：POST JSON body（避免 mbean 名 URL 编码问题）+ Basic 认证，返回解析后的 JSON 对象 */
function jolokiaRequest(
  base: string,
  payload: unknown,
  user: string,
  pass: string,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const url = new URL(base);
    // 支持 https 管理 API（adminSsl 配置）：按 URL 协议选择模块，避免明文传输凭据
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: timeoutMs
      },
      (res) => {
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
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end(body);
  });
}

/** Jolokia read 查询 */
function jolokiaRead(
  base: string,
  mbean: string,
  user: string,
  pass: string,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return jolokiaRequest(base, { type: 'read', mbean }, user, pass, timeoutMs);
}

/** Jolokia exec 操作调用（createQueue / addQueue 等） */
function jolokiaExec(
  base: string,
  mbean: string,
  operation: string,
  args: unknown[],
  user: string,
  pass: string,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return jolokiaRequest(
    base,
    { type: 'exec', mbean, operation, arguments: args },
    user,
    pass,
    timeoutMs
  );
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
  user: string,
  pass: string
): Promise<Array<MqDestination & { mbean: string }>> {
  try {
    const payload = await jolokiaRequest(
      endpoint,
      { type: 'search', mbean: 'org.apache.activemq.artemis:*,component=addresses,subcomponent=queues' },
      user,
      pass,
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

/** 探测 ActiveMQ 管理 API：返回队列/主题列表与失败原因（探测全部失败时列表为空）。
 *  customPath 提供时只探测该 Jolokia 路径（用户自定义部署兜底），否则按部署形态自动探测常见端点 */
async function probeJolokia(
  host: string,
  port: number,
  user: string,
  pass: string,
  customPath?: string,
  adminSsl?: boolean
): Promise<{ destinations: MqDestination[]; reason: string; brokerType?: AmqBrokerType }> {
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
      const searchDests = await searchArtemisQueues(endpoint, user, pass);
      if (searchDests.length > 0) {
        // 并行补队列消息数（search 只拿名字/类型；read MessageCount 为队列级准确值），
        // 单队列失败不影响整体列表
        const withCounts = await Promise.all(
          searchDests.map(async (d) => {
            try {
              const payload = await jolokiaRead(endpoint, d.mbean, user, pass, 800);
              const mc = toNum((payload?.value as Record<string, unknown> | undefined)?.MessageCount);
              return mc === undefined ? d : { ...d, messageCount: mc };
            } catch {
              return d;
            }
          })
        );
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
        payload = await jolokiaRead(endpoint, mbean, user, pass, 800);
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

/** Jolokia search：解析匹配 pattern 的 MBean 精确对象名数组。
 *  Jolokia 的 exec 不支持通配符对象名（会报 InstanceNotFoundException），必须先 search 拿到精确名；
 *  返回 { names, error } 便于透出认证失败 / 端点不存在等真实原因。 */
async function jolokiaSearch(
  base: string,
  pattern: string,
  user: string,
  pass: string,
  timeoutMs: number
): Promise<{ names: string[]; error?: string }> {
  try {
    const payload = await jolokiaRequest(
      base,
      { type: 'search', mbean: pattern },
      user,
      pass,
      timeoutMs
    );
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
async function jolokiaExecOnce(
  endpoint: string,
  mbean: string,
  operation: string,
  args: unknown[],
  user: string,
  pass: string,
  results: string[],
  label: string,
  name: string
): Promise<boolean> {
  const opLabel = operation.replace(/\(.*\)/, '');
  let payload: Record<string, unknown> | null | undefined;
  try {
    payload = await jolokiaExec(endpoint, mbean, operation, args, user, pass, 1_500);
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

/** 管理 API 端点列表（customPath 提供时只探测该路径，否则按部署形态自动探测常见端点） */
function adminEndpoints(cfg: MqConnectionConfig): { base: string; endpoints: string[] } {
  const adminPort = cfg.adminPort;
  if (!adminPort || adminPort <= 0) {
    throw new Error('未配置管理端口：可在连接配置中填写管理端口（默认 8161）');
  }
  const base = `${cfg.adminSsl ? 'https' : 'http'}://${cfg.host}:${adminPort}`;
  const customPath = cfg.adminPath?.trim();
  const endpoints = customPath
    ? [`${base}${customPath.startsWith('/') ? customPath : `/${customPath}`}`]
    : [
        `${base}/console/jolokia`,
        `${base}/jolokia`,
        `${base}/api/jolokia`,
        `${base}/hawtio/jolokia`
      ];
  return { base, endpoints };
}

/** search 解析 broker 精确对象名（Artemis 优先，Classic 兜底）；未命中时返回错误原因 */
async function searchBroker(
  endpoint: string,
  cfg: MqConnectionConfig
): Promise<{ broker: string | undefined; isArtemis: boolean; error?: string }> {
  const user = cfg.user;
  const pass = resolveSecret(cfg.password || '');
  let found = await jolokiaSearch(endpoint, 'org.apache.activemq.artemis:broker=*', user, pass, 1_500);
  if (found.names.length > 0) return { broker: found.names[0], isArtemis: true };
  found = await jolokiaSearch(
    endpoint,
    'org.apache.activemq:type=Broker,brokerName=*',
    user,
    pass,
    1_500
  );
  if (found.names.length > 0) return { broker: found.names[0], isArtemis: false };
  return { broker: undefined, isArtemis: false, error: found.error ?? 'Jolokia 未找到 broker MBean' };
}

/**
 * 通过管理 API（Jolokia）创建队列/主题：Artemis createQueue / Classic addQueue|addTopic。
 * Jolokia exec 必须用精确 broker MBean 名（通配符会 InstanceNotFoundException）：
 * 先 search 解析实际对象名，再按端点/签名依次尝试，全部失败抛人性化错误。
 */
async function jolokiaCreateQueue(
  cfg: MqConnectionConfig,
  name: string,
  destType: 'queue' | 'topic'
): Promise<void> {
  const { base, endpoints } = adminEndpoints(cfg);
  const user = cfg.user;
  const pass = resolveSecret(cfg.password || '');
  // 记录每个端点的实际结果（含 search/exec 的 Jolokia 内部错误）：HTTP 404 可能只是候选端点
  // 不存在，真正失败原因（认证 / MBean 未注册 / 签名不匹配）必须透出才能定位
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    const brokerInfo = await searchBroker(endpoint, cfg);
    if (!brokerInfo.broker) {
      results.push(`${label}=${brokerInfo.error}`);
      continue;
    }
    const { broker, isArtemis } = brokerInfo;
    if (isArtemis) {
      // 主题（MULTICAST）与队列（ANYCAST）由 routingType 区分
      const routingType = destType === 'topic' ? 'MULTICAST' : 'ANYCAST';
      // Artemis 2.44+/3.x 的 3 参签名为 createQueue(address, name, routingType)
      // （本机 2.44 实测：routingType 在第 3 位；传 [name, ANYCAST, name] 会报
      // "No enum constant RoutingType.<name>" 参数错位）。2.x 旧版为 (address, routingType, name)。
      // 新版顺序优先，旧版顺序兜底（两种顺序下 routingType 都正确，不会建错类型）。
      const done = await jolokiaExecOnce(
        endpoint,
        broker,
        'createQueue(java.lang.String,java.lang.String,java.lang.String)',
        [name, name, routingType],
        user,
        pass,
        results,
        label,
        name
      );
      if (done) return;
      // 旧版 2.x 参数顺序 (address, routingType, name) 兜底
      if (
        await jolokiaExecOnce(
          endpoint,
          broker,
          'createQueue(java.lang.String,java.lang.String,java.lang.String)',
          [name, routingType, name],
          user,
          pass,
          results,
          label,
          name
        )
      ) {
        return;
      }
      // 2 参签名仅队列语义明确（(address, queueName) 或 (address, routingType)），主题下跳过
      if (
        destType === 'queue' &&
        (await jolokiaExecOnce(
          endpoint,
          broker,
          'createQueue(java.lang.String,java.lang.String)',
          [name, name],
          user,
          pass,
          results,
          label,
          name
        ))
      ) {
        return;
      }
    } else {
      // Classic：队列 addQueue / 主题 addTopic（BrokerMBean 提供）
      const operation = destType === 'topic' ? 'addTopic' : 'addQueue';
      if (
        await jolokiaExecOnce(
          endpoint,
          broker,
          `${operation}(java.lang.String)`,
          [name],
          user,
          pass,
          results,
          label,
          name
        )
      ) {
        return;
      }
    }
  }
  throw new Error(
    `创建${destType === 'topic' ? '主题' : '队列'}失败（${results.join('；')}）：请确认管理端口可达且连接账号有管理权限`
  );
}

/**
 * 通过管理 API（Jolokia）删除队列：Artemis ActiveMQServerControl.destroyQueue /
 * Classic BrokerViewMBean.removeQueue。
 */
async function jolokiaDeleteQueue(cfg: MqConnectionConfig, name: string): Promise<void> {
  const { base, endpoints } = adminEndpoints(cfg);
  const user = cfg.user;
  const pass = resolveSecret(cfg.password || '');
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    const brokerInfo = await searchBroker(endpoint, cfg);
    if (!brokerInfo.broker) {
      results.push(`${label}=${brokerInfo.error}`);
      continue;
    }
    const { broker, isArtemis } = brokerInfo;
    // Artemis destroyQueue(String) 为 1 参全版本签名（2.18+ 另有 2 参重载，1 参兼容性最广）；
    // Classic removeQueue(String)
    const operation = isArtemis ? 'destroyQueue' : 'removeQueue';
    if (
      await jolokiaExecOnce(
        endpoint,
        broker,
        `${operation}(java.lang.String)`,
        [name],
        user,
        pass,
        results,
        label,
        name
      )
    ) {
      return;
    }
  }
  throw new Error(
    `删除队列失败（${results.join('；')}）：请确认队列存在（Artemis 队列需先停止消费者）且连接账号有管理权限`
  );
}

/**
 * 通过管理 API（Jolokia）清空队列消息：Artemis QueueControl.removeAllMessages /
 * Classic BrokerViewMBean.purgeQueue。Artemis 需先 search 解析队列精确 MBean 名
 * （exec 不支持通配符对象名）。
 */
async function jolokiaPurgeQueue(cfg: MqConnectionConfig, name: string): Promise<void> {
  const { base, endpoints } = adminEndpoints(cfg);
  const user = cfg.user;
  const pass = resolveSecret(cfg.password || '');
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    // Artemis：search 队列 MBean（queue 名精确匹配——同 address 可挂多个队列，
    // 用通配符会取到首个 MBean 造成清错队列；JMX ObjectName 引号内对 " 转义）
    const escName = name.replace(/"/g, '\\"');
    const queueFound = await jolokiaSearch(
      endpoint,
      `org.apache.activemq.artemis:*,component=addresses,queue="${escName}",subcomponent=queues`,
      user,
      pass,
      1_500
    );
    if (queueFound.names.length === 1) {
      if (
        await jolokiaExecOnce(
          endpoint,
          queueFound.names[0],
          'removeAllMessages()',
          [],
          user,
          pass,
          results,
          label,
          name
        )
      ) {
        return;
      }
    } else if (queueFound.names.length > 1) {
      // 队列名含 JMX 通配符字符（* ?）时 pattern 会匹配多个 MBean：拒绝执行，防误清其他队列
      results.push(`${label}=队列名匹配到 ${queueFound.names.length} 个 MBean，已取消清空（队列名含通配符字符？）`);
    } else {
      results.push(`${label}=Artemis 未找到队列 ${name} 的 MBean`);
    }
    // Classic：Broker.purgeQueue(name)
    const brokerInfo = await searchBroker(endpoint, cfg);
    if (brokerInfo.broker && !brokerInfo.isArtemis) {
      if (
        await jolokiaExecOnce(
          endpoint,
          brokerInfo.broker,
          'purgeQueue(java.lang.String)',
          [name],
          user,
          pass,
          results,
          label,
          name
        )
      ) {
        return;
      }
    }
  }
  throw new Error(
    `清空队列失败（${results.join('；')}）：请确认队列存在且连接账号有管理权限`
  );
}

/**
 * 通过管理 API（Jolokia）删除单条消息（Artemis QueueControl browse + removeMessage）。
 * browse 返回消息数组（text 为文本内容、messageID 为数字字符串）；内容匹配后
 * removeMessage(long) 删除（2.44 实测 status 200 返回 true）。Classic 的 browse/
 * removeMessage 结构与签名不同（String 参数、bean 属性形态），暂不支持并明确提示。
 * 返回 false = 队列中无匹配内容（可能已被消费），抛错 = 管理 API 调用失败。
 */
async function jolokiaDeleteMessage(
  cfg: MqConnectionConfig,
  name: string,
  body: string
): Promise<boolean> {
  const { base, endpoints } = adminEndpoints(cfg);
  const user = cfg.user;
  const pass = resolveSecret(cfg.password || '');
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    // search 队列精确 MBean 名（exec 不支持通配符；同 address 可挂多个队列，须唯一匹配）
    const escName = name.replace(/"/g, '\\"');
    const queueFound = await jolokiaSearch(
      endpoint,
      `org.apache.activemq.artemis:*,component=addresses,queue="${escName}",subcomponent=queues`,
      user,
      pass,
      1_500
    );
    if (queueFound.names.length !== 1) {
      results.push(`${label}=Artemis 未找到队列 ${name} 的唯一 MBean（Classic 暂不支持删除单条消息）`);
      continue;
    }
    const mbean = queueFound.names[0];
    // browse 拿消息列表（含 messageID / text），单次上限由 broker 返回（browse 为快照，不消费）
    const browse = await jolokiaExec(endpoint, mbean, 'browse()', [], user, pass, 5_000);
    const msgs = browse?.value;
    if (!Array.isArray(msgs)) {
      results.push(`${label}=browse 响应异常`);
      continue;
    }
    // 内容匹配：text 为文本消息体；bytes 消息 body 为 base64（解码后匹配）
    const hit = msgs.find((m) => {
      if (!m || typeof m !== 'object') return false;
      const rec = m as Record<string, unknown>;
      if (String(rec.text ?? '') === body) return true;
      if (typeof rec.body === 'string' && rec.body !== '') {
        try {
          return Buffer.from(rec.body, 'base64').toString('utf8') === body;
        } catch {
          return false;
        }
      }
      return false;
    });
    if (!hit) return false; // 无匹配内容（已被消费/已不在队列）
    const id = Number((hit as Record<string, unknown>).messageID);
    if (!Number.isFinite(id)) {
      results.push(`${label}=消息 ID 无法解析`);
      continue;
    }
    if (
      await jolokiaExecOnce(
        endpoint,
        mbean,
        'removeMessage(long)',
        [id],
        user,
        pass,
        results,
        label,
        name
      )
    ) {
      return true;
    }
  }
  throw new Error(`删除单条消息失败（${results.join('；')}）：请确认队列存在且连接账号有管理权限`);
}

// ── ActiveMQ Artemis（STOMP over TCP，stompit） ───────────────────────

/** ActiveMQ broker 类型（管理 API 探测识别，决定 STOMP topic 前缀） */
type AmqBrokerType = 'artemis' | 'classic';

/**
 * STOMP destination 解析（Artemis 2.44 实测，与早期版本行为不同）：
 * - Artemis：destination 原样作为 address 名，SEND/SUBSCRIBE 默认 MULTICAST（广播）语义；
 *   jms.queue./jms.topic.//queue/ 等前缀在 2.44 无特殊处理，不会触发 ANYCAST 或自动建队列。
 *   队列（ANYCAST）必须预先存在（发送/拉取前由 ensureQueueExists 自动创建），裸名即可命中；
 *   topic 用 jms.topic. 前缀或裸名均为广播语义（消息不保留，断开订阅即消失）。
 * - Classic：裸名=队列（发送自动创建），topic 需 `/topic/` 前缀。
 * brokerType 未知时按 Artemis 处理（默认连接类型为 Artemis）。
 */
function stompDest(name: string, type?: string, brokerType?: AmqBrokerType): string {
  // 帧注入防护：队列/topic 名含 \r \n \0 会破坏 SEND/SUBSCRIBE 帧结构（可伪造额外 header/命令）
  if (STOMP_CTRL_RE.test(name)) {
    throw new Error('目的地名称含非法字符（换行/空字符），已拒绝操作');
  }
  if (type !== 'topic') return name;
  return brokerType === 'classic' ? `/topic/${name}` : `jms.topic.${name}`;
}

/**
 * 发送/拉取前确保 ANYCAST 队列存在（Artemis 2.44 实测）：
 * STOMP 的 SEND/SUBSCRIBE 都不会自动创建队列——裸名 SEND 按 default-address-routing-type
 * （2.44 默认 MULTICAST）广播，队列不存在时消息被静默丢弃；jms.queue.//queue/ 前缀同样
 * 不触发建队列（destination 原样作为 address 名）。管理端口可用时探测列表并自动创建
 * （ANYCAST）。Classic 的 STOMP 裸名即队列语义且发送会 auto-create，跳过。
 * 返回 true=已确保 / false=无法确认（无管理端口或探测失败，调用方记录提示）。
 */
async function ensureQueueExists(
  cfg: MqConnectionConfig,
  name: string,
  destType: 'queue' | 'topic' | 'exchange' | undefined,
  brokerType: AmqBrokerType | undefined
): Promise<boolean> {
  // topic 走广播语义（消息不保留），无需确保；Classic 裸名即队列且发送自动建队列
  if (destType === 'topic' || brokerType === 'classic') return true;
  const adminPort = cfg.adminPort;
  if (!adminPort || adminPort <= 0) return false;
  const adminPath = cfg.adminPath?.trim();
  const customPath = adminPath ? (adminPath.startsWith('/') ? adminPath : `/${adminPath}`) : undefined;
  const probe = await probeJolokia(
    cfg.host,
    adminPort,
    cfg.user,
    resolveSecret(cfg.password || ''),
    customPath,
    cfg.adminSsl
  );
  if (!probe.brokerType) return false; // 管理 API 不可用，无法确认/创建（保持原行为发送）
  const exists = probe.destinations.some((d) => d.name === name && d.type === 'queue');
  if (exists) return true;
  try {
    await jolokiaCreateQueue(cfg, name, 'queue');
    return true;
  } catch (error) {
    console.error(
      `[mq:amq] 自动创建队列失败（${name}）：${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

/**
 * 建立临时 STOMP 连接（tail / publish 用独立短连接）。
 * 必要性：① stompit 1.0 声明 heart-beat 后不实际发送心跳，Artemis 按 10s TTL 断开长连接；
 * ② Artemis 的 unacked 消息只在会话（连接）关闭时 requeue，共享长连接会把「预览」的消息占住。
 * 短连接用完即断，天然规避这两个问题；建连成本毫秒级，可接受。
 */
function connectTempStomp(cfg: MqConnectionConfig): Promise<StompitClient> {
  const stompit = loadMqDriver('activemq') as StompitModule;
  return new Promise((resolve, reject) => {
    stompit.connect(
      {
        host: cfg.host,
        port: cfg.port,
        connectHeaders: {
          host: '/',
          login: cfg.user || 'artemis',
          passcode: resolveSecret(cfg.password || '') || 'artemis'
        },
        // TCP 连接阶段超时：stompit 的有效选项是 timeout（connectTimeout 会被静默忽略），
        // 网络黑洞时不再依赖默认 3s，给足余量；STOMP 握手阶段该选项不生效，
        // 由调用方 withMqTimeout（10s）统一兜底
        timeout: 5_000
      },
      (err, cl) => {
        if (err) {
          console.error(`[mq:amq] 临时连接失败（${cfg.host}:${cfg.port}）：${err.message}`);
          reject(new Error(`连接失败：${err.message}`));
        } else if (cl) {
          // broker 强制断开/心跳超时：stompit 会 emit('error')，必须监听避免 uncaughtException；
          // 临时连接生命周期短，只记录不触发断线通知（主连接才负责通知渲染层）
          cl.on('error', (e: Error) => {
            console.error(`[mq:amq] 临时连接异常（${cfg.host}:${cfg.port}）：${e.message}`);
          });
          resolve(cl);
        } else {
          reject(new Error('连接失败：未返回客户端'));
        }
      }
    );
  });
}

/**
 * 断开临时连接：正常走 DISCONNECT 帧等 RECEIPT（stompit 回调在 'end'/'error' 时触发）；
 * broker 不回 RECEIPT / 连接半死时回调可能永不触发 → 超时后强制 destroy 底层 TCP，
 * broker 检测到连接断开会把 unacked 消息 requeue（与优雅断开等价），防临时连接泄漏。
 */
function disconnectTemp(client: StompitClient, timeoutMs = 3_000): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.destroy?.();
      finish();
    }, timeoutMs);
    client.disconnect(() => finish());
  });
}

export async function connectActiveMq(
  cfg: MqConnectionConfig,
  onClose?: () => void
): Promise<MqDriver> {
  const stompit = loadMqDriver('activemq') as StompitModule;
  const client = await new Promise<StompitClient>((resolve, reject) => {
    stompit.connect(
      {
        host: cfg.host,
        port: cfg.port,
        connectHeaders: {
          host: '/',
          login: cfg.user || 'artemis',
          passcode: resolveSecret(cfg.password || '') || 'artemis'
        },
        // TCP 连接阶段超时：stompit 的有效选项是 timeout（connectTimeout 会被静默忽略）
        timeout: 5_000
      },
      (err, cl) => {
        if (err) reject(new Error(`连接失败：${err.message}`));
        else if (cl) resolve(cl);
        else reject(new Error('连接失败：未返回客户端'));
      }
    );
  });
  // broker 强制断开/心跳超时：stompit 会 emit('error')，必须监听避免 uncaughtException；
  // 同时通知 service 层从连接池移除并推送渲染层刷新「已连接」状态，杜绝连接池假活
  client.on('error', (err: Error) => {
    console.error(`[mq:amq] 连接已断开（${cfg.host}:${cfg.port}）：${err?.message ?? err}`);
    onClose?.();
  });
  // broker 类型：管理 API 探测成功后记录，用于 STOMP topic 前缀（Artemis jms.topic. / Classic /topic/）；
  // 未配置管理端口或探测失败时保持 undefined，stompDest 按 Artemis 默认策略处理
  let brokerType: AmqBrokerType | undefined;

  return {
    async close() {
      await new Promise<void>((resolve) => client.disconnect(() => resolve()));
    },
    async listDestinations() {
      // STOMP 协议无列表能力：配置了管理端口（Jolokia）时尝试自动探测队列/主题列表，
      // 探测失败降级为手工输入队列名（附失败原因，便于排查管理端口/账号配置）
      const adminPort = cfg.adminPort;
      if (!adminPort || adminPort <= 0) {
        return {
          destinations: [],
          error: 'STOMP 无法列出队列，请直接输入队列名进行收发'
        };
      }
      // 自定义 Jolokia 路径兜底：缺省自动探测，用户自定义部署（context path 非默认）时手工指定
      const adminPath = cfg.adminPath?.trim();
      const customPath = adminPath
        ? adminPath.startsWith('/')
          ? adminPath
          : `/${adminPath}`
        : undefined;
      const probe = await probeJolokia(
        cfg.host,
        adminPort,
        cfg.user,
        resolveSecret(cfg.password || ''),
        customPath,
        cfg.adminSsl
      );
      // 记录 broker 类型：tail/publish 的 STOMP topic 前缀按此选择（探测命中即记录，
      // 即使队列列表为空——空 broker 手输 topic 名时前缀也必须正确）
      if (probe.brokerType) brokerType = probe.brokerType;
      if (probe.destinations.length > 0) {
        return { destinations: probe.destinations };
      }
      return {
        destinations: [],
        error: `STOMP 无法列出队列，请直接输入队列名进行收发（管理 API 探测失败：${probe.reason}）`
      };
    },
    async tail(destination, count, destType?) {
      // Artemis 的 unacked 消息只在会话（连接）关闭时 requeue（NACK 不触发 requeue，已实测）：
      // 共享长连接下「预览」会把消息占住，同一连接再次拉取不会重复投递，表现为消息消失。
      // 每次拉取用独立临时连接，收完即断开 → unacked 消息自动回队列，实现预览不消费且可反复拉取。
      // topic 需 broker 专属前缀（Artemis jms.topic. / Classic /topic/）；队列用裸名，
      // 但 Artemis 2.44 裸名订阅在队列不存在时创建临时 MULTICAST 订阅队列（topic 语义），
      // 永远收不到已入队消息——订阅前先确保 ANYCAST 队列存在。
      const dest = stompDest(destination, destType, brokerType);
      if (!(await ensureQueueExists(cfg, destination, destType, brokerType))) {
        console.error(
          `[mq:amq] tail 无法确认队列存在（${destination}）：可能拉取不到已入队消息（Artemis 需先创建队列）`
        );
      }
      const temp = await connectTempStomp(cfg);
      const messages: MqMessage[] = [];
      try {
        return await new Promise<MqMessage[]>((resolve, reject) => {
          // 统一结算：订阅失败 / 收满 / 超时三者互斥（stompit 在连接被 destroy 时
          // 会给订阅回调传 err——此前只 log 不结束，用户会等满超时才得到空列表且无错误提示）
          let settled = false;
          // 静默窗口：消息少于 count 时，收到最后一条后窗口内无新消息即返回，
          // 避免「队列只有几条消息却干等满 TAIL_TIMEOUT_MS」
          let quietTimer: NodeJS.Timeout | null = null;
          const finish = (done: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (quietTimer) clearTimeout(quietTimer);
            sub.unsubscribe();
            done();
          };
          const armQuiet = (): void => {
            if (quietTimer) clearTimeout(quietTimer);
            quietTimer = setTimeout(
              () => finish(() => resolve(messages)),
              TAIL_QUIET_WINDOW_MS
            );
          };
          const sub = temp.subscribe(
            { destination: dest, ack: 'client-individual' },
            (err, message) => {
              if (err) {
                console.error(`[mq:amq] tail 订阅失败（${dest}）：${err.message}`);
                finish(() => reject(new Error(`订阅失败：${err.message}`)));
                return;
              }
              if (!message) return;
              const chunks: Buffer[] = [];
              message.on('data', (d: Buffer) => chunks.push(d));
              message.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                const headers: Record<string, string> = {};
                for (const [k, v] of Object.entries(message.headers ?? {})) {
                  if (k === 'destination' || k === 'message-id' || k === 'content-length') continue;
                  headers[k] = String(v);
                }
                // Artemis STOMP 消息带 timestamp header（毫秒），填充展示时间
                let timestamp: number | undefined;
                if (headers['timestamp'] !== undefined) {
                  const ts = Number(headers['timestamp']);
                  if (Number.isFinite(ts)) timestamp = ts;
                }
                messages.push({
                  body,
                  format: detectFormat(body),
                  headers: Object.keys(headers).length > 0 ? headers : undefined,
                  timestamp
                });
                if (messages.length >= count) {
                  finish(() => resolve(messages));
                } else {
                  armQuiet();
                }
              });
            }
          );
          // 超时兜底：无新消息时结束等待
          const timer = setTimeout(() => {
            finish(() => resolve(messages));
          }, TAIL_TIMEOUT_MS);
        });
      } finally {
        // 断开临时连接：unacked 消息 requeue，消息保留在队列可反复预览
        await disconnectTemp(temp);
        console.error(
          `[mq:amq] tail 完成（${dest}）：收到 ${messages.length} 条，临时连接已断开（消息应已 requeue）`
        );
      }
    },
    async publish(destination, body, headers, _key, destType?) {
      // stompit 1.0 的 send(headers, options) 只建帧、不写 body 也不 end()，SEND 帧永远不会发出
      // （第二参 body 被当作 streamOptions）——必须 sendString(headers, body) 才会真正发送。
      // 每次发送用独立临时连接：规避 stompit 1.0 心跳缺陷导致共享长连接被 broker 按 TTL 断开后
      // 写入失败；sendString 回调确认帧已写出再断开（DISCONNECT 帧排队在 SEND 之后，顺序不丢）。
      // topic 需 broker 专属前缀（Artemis jms.topic. / Classic /topic/）。
      // Artemis 2.44 裸名 SEND 默认广播语义且不自动建队列：队列不存在时消息被静默丢弃，
      // 表现为「发消息后拉取为空」——发送前先确保 ANYCAST 队列存在。
      const dest = stompDest(destination, destType, brokerType);
      if (!(await ensureQueueExists(cfg, destination, destType, brokerType))) {
        console.error(
          `[mq:amq] publish 无法确认队列存在（${destination}）：消息可能被 broker 丢弃（Artemis 需先创建队列）`
        );
      }
      const temp = await connectTempStomp(cfg);
      try {
        const sendHeaders: Record<string, string> = { destination: dest };
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            // STOMP 保留字防护：自定义头覆盖 destination 会把消息发到错误目标，
            // 覆盖 content-length 会破坏帧结构（按小写比较，统一防御大小写变体）；
            // content-type 允许透传（消费端识别用）
            const lower = k.toLowerCase();
            if (lower === 'destination' || lower === 'content-length') continue;
            // header 名合法性：仅字母数字与 - _ .（冒号/空格/换行等会破坏 STOMP 帧结构，
            // 导致 broker 拒绝或连接断开）
            if (!/^[a-zA-Z0-9-_.]+$/.test(k)) continue;
            // header 值含控制字符（\r \n \0）同样会破坏帧结构（伪造额外 header）：跳过该 header
            const val = String(v);
            if (STOMP_CTRL_RE.test(val)) continue;
            sendHeaders[k] = val;
          }
        }
        await new Promise<void>((resolve, reject) => {
          temp.sendString(sendHeaders, body, {}, (err) => {
            if (err) reject(new Error(`发送失败：${err.message}`));
            else resolve();
          });
        });
      } finally {
        await disconnectTemp(temp);
      }
    },
    /** 新建队列/主题：走管理 API（Jolokia exec）；未配置管理端口时提示用发送消息自动创建 */
    async createQueue(name, opts) {
      const destType = opts?.destType === 'topic' ? 'topic' : 'queue';
      console.error(
        `[mq:amq] createQueue 开始（${name}，${destType}，管理端口 ${cfg.adminPort}）`
      );
      try {
        await jolokiaCreateQueue(cfg, name, destType);
        console.error(`[mq:amq] createQueue 成功（${name}）`);
      } catch (error) {
        console.error(
          `[mq:amq] createQueue 失败（${name}）：${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    },
    /** 删除队列：走管理 API（Jolokia exec destroyQueue / removeQueue） */
    async deleteQueue(name) {
      console.error(`[mq:amq] deleteQueue 开始（${name}，管理端口 ${cfg.adminPort}）`);
      try {
        await jolokiaDeleteQueue(cfg, name);
        console.error(`[mq:amq] deleteQueue 成功（${name}）`);
      } catch (error) {
        console.error(
          `[mq:amq] deleteQueue 失败（${name}）：${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    },
    /** 清空队列消息：走管理 API（Jolokia exec removeAllMessages / purgeQueue） */
    async purge(name) {
      console.error(`[mq:amq] purge 开始（${name}，管理端口 ${cfg.adminPort}）`);
      try {
        await jolokiaPurgeQueue(cfg, name);
        console.error(`[mq:amq] purge 成功（${name}）`);
      } catch (error) {
        console.error(
          `[mq:amq] purge 失败（${name}）：${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    },
    /** 删除单条消息（内容匹配）：Jolokia browse + removeMessage（Artemis；Classic 暂不支持） */
    async deleteMessage(destination, body) {
      const adminPort = cfg.adminPort;
      if (!adminPort || adminPort <= 0) {
        throw new Error('删除单条消息需要管理端口：可在连接配置中填写管理端口（默认 8161）');
      }
      console.error(`[mq:amq] deleteMessage 开始（${destination}）`);
      try {
        const deleted = await jolokiaDeleteMessage(cfg, destination, body);
        console.error(`[mq:amq] deleteMessage 结束（${destination}）：${deleted ? '已删除' : '未找到匹配消息'}`);
        return deleted;
      } catch (error) {
        console.error(
          `[mq:amq] deleteMessage 失败（${destination}）：${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    }
  };
}
