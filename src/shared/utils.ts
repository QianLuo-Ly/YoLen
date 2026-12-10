import { isMysqlFamily, type DbKind } from './types/db';
import type { KeyValuePair } from './types';
import type { TlsVerifyMode } from './types/tls';

/**
 * 按数据库类型引用标识符（表名 / 列名 / 库名），标识符内的引号双写转义。
 * 引用符：MySQL 协议族（mysql / mariadb / doris）与 ClickHouse 用反引号（ClickHouse 双引号
 * 在部分设置下被当字符串字面量），PostgreSQL / SQLite / Oracle / 达梦 用双引号，SQL Server 用方括号。
 * 主进程（DDL / SHOW 拼接）与渲染进程（SQL 生成）共用；协议族判定复用 isMysqlFamily。
 * @param kind 数据库类型；无 SQL 标识符语义的类型（redis / mongodb / es / influxdb）抛错
 * @param name 原始标识符，不做大小写转换
 * @returns 带引用符的标识符
 */
export function quoteIdent(kind: DbKind, name: string): string {
  if (isMysqlFamily(kind) || kind === 'clickhouse') return `\`${name.replace(/`/g, '``')}\``;
  if (kind === 'mssql') return `[${name.replace(/]/g, ']]')}]`;
  // SQLite / PostgreSQL / Oracle / 达梦 用双引号包裹标识符（SQLite 也兼容反引号，双引号更符合标准 SQL）
  if (kind === 'postgres' || kind === 'sqlite' || kind === 'oracle' || kind === 'dm') {
    return `"${name.replace(/"/g, '""')}"`;
  }
  // redis / mongodb / es / influxdb 无 SQL 标识符语义，此前静默落进双引号分支，
  // 把非法调用伪装成「能编译」——显式拒绝
  if (kind === 'redis' || kind === 'mongodb' || kind === 'es' || kind === 'influxdb') {
    throw new Error(`数据库类型 ${kind} 无 SQL 标识符引用语义`);
  }
  // 新增 DbKind 漏改本函数时编译期直接报错
  return assertNever(kind, `未处理的数据库类型：${String(kind)}`);
}

/**
 * 拼接已启用查询参数到 URL（主进程发送请求与渲染层代码生成共用同一规则）。
 * @param baseUrl 原始 URL；非法时原样返回，不抛错
 * @param params 查询参数列表，只拼接 enabled 且 key 非空的项
 * @returns 追加参数后的 URL 字符串
 */
export function buildQueryString(baseUrl: string, params: KeyValuePair[]): string {
  try {
    const url = new URL(baseUrl);
    for (const p of params) {
      if (!p.enabled || !p.key) continue;
      url.searchParams.append(p.key, p.value);
    }
    return url.toString();
  } catch {
    return baseUrl;
  }
}

/** 拼接远程路径（处理根目录，SSH 模块主/渲染共用） */
export function joinRemotePath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/** 统一错误信息提取（Error 取 message，其余 String 化），主/渲染进程共用 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 错误信息解包（fetch 场景专用）：Node 原生 fetch 失败时 error.message 常为 'fetch failed'，
 * 真实原因在 error.cause（如 ERR_CONNECTION_REFUSED / ECONNREFUSED）。API / SSE / WS 各
 * handler 共用，避免每处各写一份解包逻辑。
 */
export function messageOfCause(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message;
  }
  return String(error);
}

/**
 * 穷尽性检查兜底（编译期防漏分支）：
 * 在 if/else 链或 switch 的 default 末尾调用，若该处类型未被穷尽收窄为 never，
 * TypeScript 会直接编译报错——新增联合成员（如 DbKind 新类型）漏处理任何一处分发时立即暴露。
 * 运行时理论不可达；若到达说明分支判断与类型定义脱节。
 */
export function assertNever(value: never, message?: string): never {
  throw new Error(message ?? `未处理的类型：${String(value)}`);
}

/**
 * safeStorage 加密密文前缀（加密值统一以 enc: 开头标记）。
 * 主进程 db.ts/mq.ts 与渲染层 utils/secureStore.ts 共用，避免两端各写一份漂移。
 */
export const ENC_PREFIX = 'enc:';

/**
 * 消息体展示格式自动探测：trim 后以 `{` 或 `[` 开头视为 JSON，其余为文本。
 * 主进程（MQ tail/publish 消息格式标注）与渲染层（消息回显格式）共用单一实现，
 * 避免「同样的前缀判定」两端各写一份漂移。
 */
export function detectJsonFormat(body: string): 'json' | 'text' {
  const t = body.trim();
  return t.startsWith('{') || t.startsWith('[') ? 'json' : 'text';
}

/**
 * 剥离 ANSI 转义序列与控制字符（保留 Tab/换行/回车）：
 * CSI（ESC [ 参数 中间字节 最终字节：颜色/光标/擦除）、OSC/DCS（ESC ] ... 以 BEL 或 ESC \ 终止：标题/超链接）、
 * 其余单字节 C0 控制字符。
 * 远端文本（SSH 输出、MQ 消息、K8s 日志）进提示条 / 标题 / 复制文本前必须清洗，
 * 防伪造状态行 / 超链接 / 控制字符注入（渲染安全）。
 * 正则用 fromCharCode 构造 ESC，避免字面控制字符触发 ESLint no-control-regex。
 */
const ESC_CHAR = String.fromCharCode(27);
const ANSI_CSI_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const ANSI_C0_RE = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]`, 'g');

/**
 * 线性扫描剥 OSC/DCS 序列（ESC] ... 以 BEL 或 ESC \ 终止）。
 * 不用正则：lazy 量词 + 二选一终止符在「大量 ESC] 起点且无终止符」的文本上
 * 最坏 O(n²)（实测 32k 输入 1.3s，1MB 级会冻结界面数十秒）；indexOf 每段一次、
 * 段间不重叠，最坏 O(n)。未闭合的 OSC 按吞到串尾处理。
 */
function stripOscSequences(text: string): string {
  const BEL = String.fromCharCode(7);
  const ST = `${ESC_CHAR}\\`;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf(`${ESC_CHAR}]`, i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const bel = text.indexOf(BEL, start + 2);
    const st = text.indexOf(ST, start + 2);
    if (bel === -1 && st === -1) break; // 未闭合：剩余全部吞掉
    i = bel === -1 ? st + 2 : st === -1 ? bel + 1 : Math.min(bel + 1, st + 2);
  }
  return out;
}

export function stripAnsi(text: string): string {
  return stripOscSequences(text).replace(ANSI_CSI_RE, '').replace(ANSI_C0_RE, '');
}

/**
 * 并发限制执行：最多 limit 个任务同时进行，按序写入结果（与输入同序）。
 * 纯函数（无 Electron 依赖），主进程驱动安装、Jolokia 探测等场景共用。
 * @param items 待处理项
 * @param limit 最大并发数；≤ 0 时退化为 0 并发（不执行任何任务）
 * @param fn 处理函数，接收项与其原始下标
 * @returns 与输入同序的结果数组；items 为空时返回空数组
 */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * TLS 校验策略判定（纯函数，三端共用，便于单测覆盖）。
 * 规则：
 * 1. 显式设置 tlsMode → 以其为准（含「有 CA 但仍放宽」的调试场景）；
 * 2. 未设置 → verify（默认严格校验）。
 * 默认不放行自签名：那等于关闭证书链校验，中间人可解密全部流量并窃取口令，且界面上
 * 看不出自己没受保护。自签名场景须显式选「放宽」或导入该证书 CA，不做静默降级。
 * @param mode 用户配置的校验策略（未设置时为 undefined）
 * @returns 生效的校验策略
 */
export function resolveTlsMode(mode: TlsVerifyMode | undefined): TlsVerifyMode {
  if (mode === 'verify' || mode === 'insecure') return mode;
  return 'verify';
}

/**
 * Flux 字符串字面量转义（InfluxDB 2.x 查询语言）。
 * Flux 双引号字符串支持 `\\`、`\"`、`\n`、`\t`、`\$` 转义（Go 风格）；
 * `${` 在字符串内触发模板插值，`$` 一律转义中和，防用户可控的 Bucket/Measurement 名
 * 把任意 Flux 表达式注入脚本（与 SQL 转义同级的注入防线）。
 * 主进程（buckets/measurements 列表脚本）与渲染层（Measurement 预览脚本）共用，单一实现。
 */
export function fluxQuote(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`;
}

/**
 * 列出指定 Bucket 下全部 Measurement 的 Flux 脚本。
 * schema.measurements 为官方 schema 包（InfluxDB 2.x），结果列名为 `_value`。
 */
export function fluxListMeasurements(bucket: string): string {
  return `import "influxdata/influxdb/schema"\n  schema.measurements(bucket: ${fluxQuote(bucket)})`;
}

/** Flux range 起始表达式白名单（相对时间段或 0 = 不限），防脚本注入（配合 fluxQuote 纵深防御） */
export const FLUX_RANGE_START_RE = /^(?:0|-\d+[hdwm])$/;

/**
 * Flux tag key 白名单：只允许 ASCII 标识符。
 * tag key 会以 `r.<key>` 形式直接拼进脚本（无法用 fluxQuote 转义标识符），必须严校验。
 */
export const FLUX_TAG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Measurement 数据预览 Flux 脚本（渲染层 MeasurementView 与主进程共用同一拼装规则）：
 * 过滤 _measurement 后按 series 分组取最近 N 条（limit 为 per-table 语义，无 group() 合并
 * ——合并异构 series 列集会触发 Flux schema 冲突错误），全局行数上限由主进程执行层兜底。
 * start 必须通过 FLUX_RANGE_START_RE 白名单校验，非法值直接抛错（不静默拼接）。
 *
 * tagFilter 用于把视图缩窄到单个 series（如只看 host=a）：tag key 过标识符白名单，
 * 值走 fluxQuote 转义。
 */
export function fluxMeasurementPreview(
  bucket: string,
  measurement: string,
  start: string,
  perSeriesLimit: number,
  tagFilter?: { tag: string; value: string }
): string {
  if (!FLUX_RANGE_START_RE.test(start)) {
    throw new Error(`非法的 Flux range 起始值：${start}`);
  }
  if (!Number.isInteger(perSeriesLimit) || perSeriesLimit < 1 || perSeriesLimit > 10_000) {
    throw new Error(`非法的 per-series limit：${perSeriesLimit}`);
  }
  if (tagFilter && !FLUX_TAG_KEY_RE.test(tagFilter.tag)) {
    throw new Error(`非法的 Flux tag key：${tagFilter.tag}`);
  }
  return [
    `from(bucket: ${fluxQuote(bucket)})`,
    `  |> range(start: ${start})`,
    `  |> filter(fn: (r) => r._measurement == ${fluxQuote(measurement)})`,
    ...(tagFilter
      ? [`  |> filter(fn: (r) => r.${tagFilter.tag} == ${fluxQuote(tagFilter.value)})`]
      : []),
    `  |> sort(columns: ["_time"], desc: true)`,
    `  |> limit(n: ${perSeriesLimit})`
  ].join('\n');
}
