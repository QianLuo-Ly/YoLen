import { isMysqlFamily, type DbKind } from './types/db';
import type { KeyValuePair } from './types';
import type { TlsVerifyMode } from './types/tls';

/**
 * 按数据库类型引用标识符（表名 / 列名 / 库名）：
 * MySQL 协议族（mysql / mariadb / doris）与 ClickHouse 用反引号
 * （ClickHouse 双引号在部分设置下被当字符串字面量，反引号恒为标识符；
 * MariaDB 协议兼容、Doris 走 MySQL 协议，标识符语法与 MySQL 一致，统一反引号）、
 * PostgreSQL 用双引号、SQL Server 用方括号，标识符内的引号双写转义。
 * 主进程（DDL/SHOW 拼接）与渲染进程（SQL 生成）共用，语义统一。
 * 协议族判定复用 isMysqlFamily 单一事实源，新增协议兼容类型无需改本函数。
 */
export function quoteIdent(kind: DbKind, name: string): string {
  if (isMysqlFamily(kind) || kind === 'clickhouse') return `\`${name.replace(/`/g, '``')}\``;
  if (kind === 'mssql') return `[${name.replace(/]/g, ']]')}]`;
  // SQLite / PostgreSQL 用双引号包裹标识符（SQLite 也兼容反引号，双引号更符合标准 SQL）
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * 拼接已启用查询参数到 URL（主进程发送请求与渲染层代码生成共用同一规则，
 * 避免「同一规则两端各写一份」漂移）。URL 非法时原样返回 baseUrl。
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
 * 防伪造状态行 / 超链接 / 控制字符注入（AGENTS.md §5.3 渲染安全）。
 * 正则用 fromCharCode 构造 ESC，避免字面控制字符触发 ESLint no-control-regex。
 */
const ESC_CHAR = String.fromCharCode(27);
const ANSI_CSI_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const ANSI_OSC_RE = new RegExp(`${ESC_CHAR}\\]${'[\\s\\S]*?'}(?:\\x07|${ESC_CHAR}\\\\)`, 'g');
const ANSI_C0_RE = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]`, 'g');

export function stripAnsi(text: string): string {
  return text.replace(ANSI_CSI_RE, '').replace(ANSI_OSC_RE, '').replace(ANSI_C0_RE, '');
}

/**
 * 并发限制执行：最多 limit 个任务同时进行，按序写入结果（与输入同序）。
 * 纯函数（无 Electron 依赖），主进程驱动安装（install.ts）、Jolokia 探测（mq/jolokia.ts）
 * 等场景共用，避免各模块各写一份（§5.6 复用优先）。
 * limit ≤ 0 时退化为 0 并发（不执行任何任务）；items 为空直接返回空数组。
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
 * TLS 校验策略判定（纯函数，主进程主/渲染侧共用，便于单测覆盖）。
 *
 * 规则：
 * 1. 显式设置 tlsMode → 以其为准（用户显式意图最高，包括「有 CA 但仍放宽」的调试场景）；
 * 2. 未设置 → **verify（默认严格校验）**。
 *
 * 为什么改掉「未导入 CA 就放行自签名」：那等于默认关闭证书链校验，中间人可解密全部流量
 * 并窃取数据库/MQ 口令 —— 与「企业级工具」的定位直接冲突，且用户从界面上看不出自己没受保护。
 * 自签名场景改为**显式**选择「放宽」，或导入该证书的 CA；默认路径不再有静默降级。
 * 原 `hasCustomCa` 参数随默认值变更失去意义，已从签名移除（有 CA 与否都校验）。
 */
export function resolveTlsMode(mode: TlsVerifyMode | undefined): TlsVerifyMode {
  if (mode === 'verify' || mode === 'insecure') return mode;
  return 'verify';
}
