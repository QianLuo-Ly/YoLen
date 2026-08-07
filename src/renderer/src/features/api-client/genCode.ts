import type { ApiRequestItem, KeyValuePair } from '@shared/types';

/** 已启用参数拼成查询串（与主进程 buildUrl 同规则） */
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

/** 已启用的请求头 */
export function activeHeaders(headers: KeyValuePair[]): [string, string][] {
  return headers.filter((h) => h.enabled && h.key).map((h) => [h.key, h.value]);
}

/** 请求体文本（none 或空返回 undefined） */
function bodyText(req: Pick<ApiRequestItem, 'body'>): string | undefined {
  if (req.body.type === 'none' || !req.body.content) return undefined;
  return req.body.content;
}

/** 生成 curl 命令（shell 单引号包裹，内部单引号转义） */
export function genCurl(
  req: Pick<ApiRequestItem, 'method' | 'url' | 'params' | 'headers' | 'body'>
): string {
  const url = buildQueryString(req.url, req.params);
  const lines = [`curl -X ${req.method} '${url}'`];
  for (const [k, v] of activeHeaders(req.headers)) {
    lines.push(`  -H '${k}: ${v}'`);
  }
  const body = bodyText(req);
  if (body !== undefined) {
    lines.push(`  -d '${body.replace(/'/g, "'\\''")}'`);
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
  lines.push(`fetch('${url}', {`);
  lines.push(`  method: '${req.method}',`);
  if (headers.length > 0) {
    lines.push('  headers: {');
    for (const [k, v] of headers) lines.push(`    '${k}': '${v}',`);
    lines.push('  },');
  }
  if (body !== undefined) lines.push(`  body: '${body.replace(/'/g, "\\'")}',`);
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
  lines.push(`url = "${url}"`);
  if (headers.length > 0) {
    lines.push('headers = {');
    for (const [k, v] of headers) lines.push(`    "${k}": "${v}",`);
    lines.push('}');
  }
  const args = [`"${req.method}"`, 'url'];
  if (headers.length > 0) args.push('headers=headers');
  if (body !== undefined) args.push(`data="${body.replace(/"/g, '\\"')}"`);
  lines.push(`resp = requests.request(${args.join(', ')})`);
  lines.push('print(resp.status_code, resp.text)');
  return lines.join('\n');
}
