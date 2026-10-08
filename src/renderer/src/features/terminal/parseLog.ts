/** HTTP 方法 + 路径/URL 匹配（如 "GET /api/users"、"POST https://api.example.com/x"） */
const REQUEST_RE =
  /\b(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(https?:\/\/[^\s"'`<>]+|\/[^\s"'`<>]+)/i;

/** 从终端日志行解析 HTTP 请求（method + url）；无匹配返回 null */
export function parseLogRequest(line: string): { method: string; url: string } | null {
  const m = line.match(REQUEST_RE);
  if (!m) return null;
  const method = m[1].toUpperCase();
  // 去掉行尾可能跟随的状态码/耗时（"200 12ms"）与标点
  let url = m[2].replace(/[),;]+$/, '');
  // 相对路径 → 补默认本地地址（可后续在请求编辑器中修改）
  if (url.startsWith('/')) url = `http://localhost:3000${url}`;
  return { method, url };
}

/** 从终端日志行提取 traceID（trace_id / trace-id / traceId 或 32 位 hex）；无匹配返回 null */
export function extractTraceId(line: string): string | null {
  const m = line.match(/trace[-_]?id["'\s:=]+([\w-]{8,})/i) ?? line.match(/\b([0-9a-f]{32})\b/i);
  return m ? m[1] : null;
}

/** 候选定位值的最大长度：超长（如 base64 大块）不是定位值，长于该值一律丢弃 */
const MAX_LOG_VALUE_LEN = 128;

// 按可信度从高到低排列的四类候选（各自全局匹配）：
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** 带标签的 id：xxx_id / xxxId / xxx-id，后跟 : = 或空白，再跟值（extractTraceId 的泛化） */
const LABELLED_ID_RE = /\b([A-Za-z][A-Za-z0-9]*[-_]?[Ii][Dd])["'\s:=]+([\w.-]{4,})/g;
const HEX32_RE = /\b[0-9a-f]{32}\b/gi;
const HEX16_RE = /\b[0-9a-f]{16}\b/gi;
/** 独立数字串（6 位以上：订单号 / 雪花 id / 时间戳主键） */
const DIGITS_RE = /\b\d{6,}\b/g;

/**
 * 从日志行提取可用于查库的候选定位值（按可信度排序、去重、限长限数）。
 * 可信度顺序：UUID → 带标签的 id → 32/16 位 hex → 独立数字串；
 * 同一条值只保留首次出现，且更高可信度候选若包含它（如 UUID 中的某段数字）不再重复给出。
 * 无匹配返回空数组（绝不返回臆造值）。
 */
export function extractLogValues(line: string, max = 5): string[] {
  if (!line) return [];
  const out: string[] = [];
  const add = (value: string) => {
    const v = value.trim();
    // 丢弃空值 / 超长值（超长通常是大段文本而非定位值）
    if (!v || v.length > MAX_LOG_VALUE_LEN) return;
    // 去重 + 抑制子串：已收录的更高可信度候选包含当前值时跳过
    if (out.some((seen) => seen.includes(v))) return;
    out.push(v);
  };

  for (const m of line.matchAll(UUID_RE)) add(m[0]);
  for (const m of line.matchAll(LABELLED_ID_RE)) add(m[2]);
  for (const m of line.matchAll(HEX32_RE)) add(m[0]);
  for (const m of line.matchAll(HEX16_RE)) add(m[0]);
  for (const m of line.matchAll(DIGITS_RE)) add(m[0]);

  return out.slice(0, Math.max(0, max));
}
