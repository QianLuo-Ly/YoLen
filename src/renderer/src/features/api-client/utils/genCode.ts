import type { ApiRequestItem, KeyValuePair } from '@shared/types';
import { buildQueryString } from '@shared/utils';

/** 已启用的请求头 */
export function activeHeaders(headers: KeyValuePair[]): [string, string][] {
  return headers.filter((h) => h.enabled && h.key).map((h) => [h.key, h.value]);
}

/** 请求体文本（none 或空返回 undefined） */
function bodyText(req: Pick<ApiRequestItem, 'body'>): string | undefined {
  if (req.body.type === 'none' || !req.body.content) return undefined;
  return req.body.content;
}

/** shell 单引号包裹并转义：' → '\''（curl 参数用） */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** JS 单引号字符串转义：\ → \\、' → \'、换行 → \n、回车 → \r（fetch 代码用）
 *  \r 必须处理：Windows 换行（CRLF）的 Body 粘进来时，裸 CR 会让生成的代码语法错误 */
function jsQuote(s: string): string {
  return `'${s
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}'`;
}

/** Python 双引号字符串转义：\ → \\、" → \"、换行 → \n、回车 → \r（requests 代码用） */
function pyQuote(s: string): string {
  return `"${s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`;
}

/** 生成 curl 命令（shell 单引号包裹，URL/header/body 内部单引号统一转义） */
export function genCurl(
  req: Pick<ApiRequestItem, 'method' | 'url' | 'params' | 'headers' | 'body'>
): string {
  const url = buildQueryString(req.url, req.params);
  const lines = [`curl -X ${req.method} ${shellQuote(url)}`];
  for (const [k, v] of activeHeaders(req.headers)) {
    lines.push(`  -H ${shellQuote(`${k}: ${v}`)}`);
  }
  const body = bodyText(req);
  if (body !== undefined) {
    lines.push(`  -d ${shellQuote(body)}`);
  }
  return lines.join(' \\\n');
}

/** 生成 JavaScript fetch 代码 */
export function genFetch(
  req: Pick<ApiRequestItem, 'method' | 'url' | 'params' | 'headers' | 'body'>
): string {
  const url = buildQueryString(req.url, req.params);
  const headers = activeHeaders(req.headers);
  const body = bodyText(req);
  const lines: string[] = [];
  lines.push(`fetch(${jsQuote(url)}, {`);
  lines.push(`  method: ${jsQuote(req.method)},`);
  if (headers.length > 0) {
    lines.push('  headers: {');
    for (const [k, v] of headers) lines.push(`    ${jsQuote(k)}: ${jsQuote(v)},`);
    lines.push('  },');
  }
  if (body !== undefined) lines.push(`  body: ${jsQuote(body)},`);
  lines.push('})');
  return lines.join('\n');
}

/** 生成 Python requests 代码 */
export function genPython(
  req: Pick<ApiRequestItem, 'method' | 'url' | 'params' | 'headers' | 'body'>
): string {
  const url = buildQueryString(req.url, req.params);
  const headers = activeHeaders(req.headers);
  const body = bodyText(req);
  const lines: string[] = [];
  lines.push('import requests');
  lines.push('');
  lines.push(`url = ${pyQuote(url)}`);
  if (headers.length > 0) {
    lines.push('headers = {');
    for (const [k, v] of headers) lines.push(`    ${pyQuote(k)}: ${pyQuote(v)},`);
    lines.push('}');
  }
  const args = [pyQuote(req.method), 'url'];
  if (headers.length > 0) args.push('headers=headers');
  if (body !== undefined) args.push(`data=${pyQuote(body)}`);
  lines.push(`resp = requests.request(${args.join(', ')})`);
  lines.push('print(resp.status_code, resp.text)');
  return lines.join('\n');
}
