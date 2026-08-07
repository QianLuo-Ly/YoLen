import { dialog, BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import type {
  ApiAuth,
  ApiFileResult,
  ApiImportResult,
  ApiRequestItem,
  ApiRequestData,
  ApiResponseResult,
  KeyValuePair
} from '@shared/types';

/** 响应体大小上限：10 MB（超出截断显示） */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** 请求超时：30 秒 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 拼接查询参数到 URL */
function buildUrl(baseUrl: string, params: KeyValuePair[]): string {
  const url = new URL(baseUrl);
  for (const p of params) {
    if (!p.enabled || !p.key) continue;
    url.searchParams.append(p.key, p.value);
  }
  return url.toString();
}

/** 过滤并构造请求头 */
function buildHeaders(pairs: KeyValuePair[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const h of pairs) {
    if (!h.enabled || !h.key) continue;
    headers[h.key] = h.value;
  }
  return headers;
}

/** 根据认证配置注入 Authorization 头或查询参数（显式认证优先于手动头） */
function applyAuth(url: URL, headers: Record<string, string>, auth: ApiAuth | undefined): void {
  if (!auth) return;
  switch (auth.type) {
    case 'basic': {
      const username = auth.basic?.username ?? '';
      const password = auth.basic?.password ?? '';
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      break;
    }
    case 'bearer': {
      const token = auth.bearer?.token;
      if (token) headers.Authorization = `Bearer ${token}`;
      break;
    }
    case 'apikey': {
      const key = auth.apikey?.key ?? '';
      if (!key) break;
      if (auth.apikey?.addTo === 'query') {
        url.searchParams.set(key, auth.apikey?.value ?? '');
      } else {
        headers[key] = auth.apikey?.value ?? '';
      }
      break;
    }
    case 'none':
    default:
      break;
  }
}

/** 根据请求体类型构造 body 字符串（none 返回 undefined） */
function buildBody(body: ApiRequestData['body']): string | undefined {
  if (body.type === 'none' || !body.content) return undefined;
  if (body.type === 'json') {
    // 尽量原样发送，非法 JSON 也按原文发送
    return body.content;
  }
  return body.content;
}

/**
 * 发送 HTTP 请求（主进程执行，规避渲染进程 CORS 限制）。
 * 使用 Node 原生 fetch（undici），支持超时与响应体大小控制。
 */
export async function sendApiRequest(request: ApiRequestData): Promise<ApiResponseResult> {
  const start = Date.now();
  try {
    const url = new URL(buildUrl(request.url, request.params));
    const headers = buildHeaders(request.headers);
    // 认证配置 → 注入 Authorization 头 / 查询参数
    applyAuth(url, headers, request.auth);
    const body = buildBody(request.body);

    const response = await fetch(url, {
      method: request.method,
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const buffer = await response.arrayBuffer();
    const sizeBytes = buffer.byteLength;
    const truncated = sizeBytes > MAX_BODY_BYTES;
    const text = new TextDecoder().decode(truncated ? buffer.slice(0, MAX_BODY_BYTES) : buffer);

    return {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      bodyText: truncated ? `${text}\n\n[响应体超过 10MB，已截断显示]\n` : text,
      sizeBytes,
      durationMs: Date.now() - start
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: 0,
      statusText: '',
      headers: {},
      bodyText: '',
      sizeBytes: 0,
      durationMs: Date.now() - start,
      error: message
    };
  }
}

/** 当前聚焦窗口（对话框宿主） */
function hostWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
}

/** 导出请求到 JSON 文件（保存对话框） */
export async function exportApiRequest(data: ApiRequestItem): Promise<ApiFileResult> {
  const win = hostWindow();
  if (!win) return { ok: false, error: '无窗口' };
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出请求',
    defaultPath: `${data.name || 'request'}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (canceled || !filePath) return { ok: false };
  try {
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
    return { ok: true, path: filePath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 从 JSON 文件导入请求（打开对话框），返回完整请求条目 */
export async function importApiRequest(): Promise<ApiImportResult> {
  const win = hostWindow();
  if (!win) return { ok: false, error: '无窗口' };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '导入请求',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths[0]) return { ok: false };
  try {
    const text = await fs.readFile(filePaths[0], 'utf-8');
    const data = JSON.parse(text) as ApiRequestItem;
    if (!data || typeof data.id !== 'string' || typeof data.name !== 'string') {
      return { ok: false, error: '不是有效的 YoLen 请求文件' };
    }
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
