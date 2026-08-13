import type { MqConnectionConfig, MqDestination, MqMessage } from '@shared/types';
import * as http from 'node:http';
import * as https from 'node:https';
import {
  detectFormat,
  loadMqDriver,
  MQ_OP_TIMEOUT_MS,
  resolveSecret,
  TAIL_TIMEOUT_MS,
  type MqDriver
} from './util';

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
}
interface StompitModule {
  connect(
    options: {
      host: string;
      port: number;
      connectHeaders: Record<string, string>;
      ssl?: unknown;
      /** 连接/握手超时（stompit 默认无超时，网络黑洞会永久挂起） */
      connectTimeout?: number;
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
  // Artemis addresses 组件形态：QueueNames 与 RoutingTypes 一一对应（ANYCAST=队列 / MULTICAST=主题）
  if (Array.isArray(a.QueueNames)) {
    const types = Array.isArray(a.RoutingTypes) ? a.RoutingTypes : [];
    a.QueueNames.forEach((n, i) => {
      if (typeof n !== 'string') return;
      const rt = typeof types[i] === 'string' ? String(types[i]) : '';
      dests.push({ name: n, type: rt === 'MULTICAST' ? 'topic' : 'queue' });
    });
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
): Promise<{ destinations: MqDestination[]; reason: string }> {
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
  // 单请求超时 0.8s：10 个探测（3+3+2+2）最坏 8s，留足余量不触发 10s 外层兜底
  for (const { endpoint, mbeans } of probes) {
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
      collectJolokiaValue(value, dests);
      if (dests.length > 0) return { destinations: dedupeDests(dests), reason: '' };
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
  return { destinations: [], reason };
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
  if (status >= 200 && status < 300) return true; // 创建成功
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

/**
 * 通过管理 API（Jolokia）创建队列：Artemis createQueue / Classic addQueue。
 * Jolokia exec 必须用精确 broker MBean 名（通配符会 InstanceNotFoundException）：
 * 先 search 解析实际对象名，再按端点/签名依次尝试，全部失败抛人性化错误。
 */
async function jolokiaCreateQueue(cfg: MqConnectionConfig, name: string): Promise<void> {
  const adminPort = cfg.adminPort;
  if (!adminPort || adminPort <= 0) {
    throw new Error(
      '未配置管理端口，无法直接创建队列：可在连接配置中填写管理端口（默认 8161），或直接向该队列名发送一条消息自动创建'
    );
  }
  const base = `${cfg.adminSsl ? 'https' : 'http'}://${cfg.host}:${adminPort}`;
  const user = cfg.user;
  const pass = resolveSecret(cfg.password || '');
  const artemisPattern = 'org.apache.activemq.artemis:broker=*';
  const classicPattern = 'org.apache.activemq:type=Broker,brokerName=*';
  // 端点顺序同列表探测；customPath 提供时只探测该路径（自定义部署兜底，与列表探测保持一致）
  const customPath = cfg.adminPath?.trim();
  const endpoints = customPath
    ? [`${base}${customPath.startsWith('/') ? customPath : `/${customPath}`}`]
    : [
        `${base}/console/jolokia`,
        `${base}/jolokia`,
        `${base}/api/jolokia`,
        `${base}/hawtio/jolokia`
      ];
  // 记录每个端点的实际结果（含 search/exec 的 Jolokia 内部错误）：HTTP 404 可能只是候选端点
  // 不存在，真正失败原因（认证 / MBean 未注册 / 签名不匹配）必须透出才能定位
  const results: string[] = [];
  for (const endpoint of endpoints) {
    const label = endpoint.replace(base, '');
    // 1) 解析 broker 精确对象名（Artemis 优先，Classic 兜底）
    let found = await jolokiaSearch(endpoint, artemisPattern, user, pass, 1_500);
    const isArtemis = found.names.length > 0;
    if (!isArtemis) {
      found = await jolokiaSearch(endpoint, classicPattern, user, pass, 1_500);
    }
    if (found.names.length === 0) {
      results.push(`${label}=${found.error ?? 'Jolokia 未找到 broker MBean'}`);
      continue;
    }
    const broker = found.names[0]; // 单 broker 部署取第一个
    if (isArtemis) {
      // Artemis 2.44+/3.x 的 3 参签名为 createQueue(address, name, routingType)
      // （本机 2.44 实测：routingType 在第 3 位；传 [name, ANYCAST, name] 会报
      // "No enum constant RoutingType.<name>" 参数错位）。2.x 旧版为 (address, routingType, name)。
      // 新版顺序优先，旧版顺序兜底；2 参最后兜底且传 [name, name]：
      // 该重载语义在不同版本可能是 (address, queueName) 或 (address, routingType)，
      // 传 [name, name] 两种语义下都不会把队列建错名（routingType 语义下会报错而非静默建错）。
      const done = await jolokiaExecOnce(
        endpoint,
        broker,
        'createQueue(java.lang.String,java.lang.String,java.lang.String)',
        [name, name, 'ANYCAST'],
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
          [name, 'ANYCAST', name],
          user,
          pass,
          results,
          label,
          name
        )
      ) {
        return;
      }
      if (
        await jolokiaExecOnce(
          endpoint,
          broker,
          'createQueue(java.lang.String,java.lang.String)',
          [name, name],
          user,
          pass,
          results,
          label,
          name
        )
      ) {
        return;
      }
    } else if (
      await jolokiaExecOnce(
        endpoint,
        broker,
        'addQueue(java.lang.String)',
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
  throw new Error(`创建队列失败（${results.join('；')}）：请确认管理端口可达且连接账号有管理权限`);
}

// ── ActiveMQ Artemis（STOMP over TCP，stompit） ───────────────────────

/** Artemis STOMP destination 解析：topic（MULTICAST 队列）需 `jms.topic.` 前缀，队列（ANYCAST）用裸名。
 *  STOMP 裸名默认 ANYCAST 语义，订阅/投递到 multicast 队列必须用 jms.topic. 前缀（已实测确认）。 */
function stompDest(name: string, type?: string): string {
  return type === 'topic' ? `jms.topic.${name}` : name;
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
        // 连接/握手超时：stompit 默认无超时，网络黑洞时永久挂起（配合 withMqTimeout 双保险）
        connectTimeout: MQ_OP_TIMEOUT_MS
      },
      (err, cl) => {
        if (err) {
          console.error(`[mq:amq] 临时连接失败（${cfg.host}:${cfg.port}）：${err.message}`);
          reject(new Error(`连接失败：${err.message}`));
        } else if (cl) {
          console.error(`[mq:amq] 临时连接成功（${cfg.host}:${cfg.port}）`);
          resolve(cl);
        } else {
          reject(new Error('连接失败：未返回客户端'));
        }
      }
    );
  });
}

export async function connectActiveMq(cfg: MqConnectionConfig): Promise<MqDriver> {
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
        // 连接/握手超时：stompit 默认无超时，网络黑洞时永久挂起（配合 withMqTimeout 双保险）
        connectTimeout: MQ_OP_TIMEOUT_MS
      },
      (err, cl) => {
        if (err) reject(new Error(`连接失败：${err.message}`));
        else if (cl) resolve(cl);
        else reject(new Error('连接失败：未返回客户端'));
      }
    );
  });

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
      if (probe.destinations.length > 0) return { destinations: probe.destinations };
      return {
        destinations: [],
        error: `STOMP 无法列出队列，请直接输入队列名进行收发（管理 API 探测失败：${probe.reason}）`
      };
    },
    async tail(destination, count, destType?) {
      // Artemis 的 unacked 消息只在会话（连接）关闭时 requeue（NACK 不触发 requeue，已实测）：
      // 共享长连接下「预览」会把消息占住，同一连接再次拉取不会重复投递，表现为消息消失。
      // 每次拉取用独立临时连接，收完即断开 → unacked 消息自动回队列，实现预览不消费且可反复拉取。
      // topic（MULTICAST）订阅需 jms.topic. 前缀（裸名默认 ANYCAST，收不到 multicast 队列）。
      const dest = stompDest(destination, destType);
      const temp = await connectTempStomp(cfg);
      const messages: MqMessage[] = [];
      try {
        return await new Promise<MqMessage[]>((resolve) => {
          const sub = temp.subscribe(
            { destination: dest, ack: 'client-individual' },
            (err, message) => {
              if (err) {
                console.error(`[mq:amq] tail 订阅失败（${dest}）：${err.message}`);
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
                messages.push({
                  body,
                  format: detectFormat(body),
                  headers: Object.keys(headers).length > 0 ? headers : undefined
                });
                if (messages.length >= count) {
                  clearTimeout(timer);
                  sub.unsubscribe();
                  resolve(messages);
                }
              });
            }
          );
          // 超时兜底：无新消息时结束等待
          const timer = setTimeout(() => {
            sub.unsubscribe();
            resolve(messages);
          }, TAIL_TIMEOUT_MS);
        });
      } finally {
        // 断开临时连接：unacked 消息 requeue，消息保留在队列可反复预览
        await new Promise<void>((res) => temp.disconnect(() => res()));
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
      // topic（MULTICAST）投递需 jms.topic. 前缀（裸名默认 ANYCAST）。
      const dest = stompDest(destination, destType);
      const temp = await connectTempStomp(cfg);
      try {
        const sendHeaders: Record<string, string> = { destination: dest };
        if (headers) {
          for (const [k, v] of Object.entries(headers)) sendHeaders[k] = String(v);
        }
        await new Promise<void>((resolve, reject) => {
          temp.sendString(sendHeaders, body, {}, (err) => {
            if (err) reject(new Error(`发送失败：${err.message}`));
            else resolve();
          });
        });
      } finally {
        await new Promise<void>((res) => temp.disconnect(() => res()));
      }
    },
    /** 新建队列：走管理 API（Jolokia exec）；未配置管理端口时提示用发送消息自动创建 */
    async createQueue(name) {
      console.error(`[mq:amq] createQueue 开始（${name}，管理端口 ${cfg.adminPort}）`);
      try {
        await jolokiaCreateQueue(cfg, name);
        console.error(`[mq:amq] createQueue 成功（${name}）`);
      } catch (error) {
        console.error(
          `[mq:amq] createQueue 失败（${name}）：${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    }
  };
}
