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
  const m =
    line.match(/trace[-_]?id["'\s:=]+([\w-]{8,})/i) ??
    line.match(/\b([0-9a-f]{32})\b/i);
  return m ? m[1] : null;
}
