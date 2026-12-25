import { ipcMain, type WebContents } from 'electron';
import { IpcChannels, type KeyValuePair, type SseEvent } from '@shared/types';
import { messageOfCause } from '@shared/utils';
import { assertSafeRequestUrl, isTrustedSender } from '../../security/trust';
import { onRendererContextLost, registerQuitCleanup } from '../../lifecycle';
import { proxyFetch } from '../../../proxy';
import { checkStringPairs } from '../../validateCommon';

/** 活跃的 SSE 连接（connectionId → 控制句柄） */
const connections = new Map<string, { controller: AbortController; target: WebContents }>();

/** 单连接累计输出上限（SSE 单连接输出 1MB），超出即中止并通知（防内存无界增长） */
const MAX_SSE_OUTPUT_BYTES = 1024 * 1024;
/** connectionId 长度上限（形如 sse_<uuid>，≤64；留足余量） */
const MAX_CONN_ID_LEN = 128;
/** 连接 URL 长度上限（普通字符串 1MB 内的合理 SSE URL 上限） */
const MAX_SSE_URL_LEN = 8192;
/** 请求头数量上限（防被攻陷渲染层灌入超长 headers 数组） */
const MAX_HEADER_COUNT = 200;

/** connectionId 参数校验：非空字符串且长度受限 */
function isValidConnId(connectionId: unknown): connectionId is string {
  return (
    typeof connectionId === 'string' &&
    connectionId.length > 0 &&
    connectionId.length <= MAX_CONN_ID_LEN
  );
}

/** headers 参数校验：复用共享键值对上限（条数 / 键长 / 值长 / 序列化体积） */
function isValidHeaders(headers: unknown): headers is KeyValuePair[] {
  return checkStringPairs(headers, '请求头', { maxCount: MAX_HEADER_COUNT }) === null;
}

/**
 * 跨块安全的换行归一化：把本块文本拼到缓冲后再替换 CRLF/CR，
 * 末尾孤立 `\r` 留待下一块确认是否为 CRLF 的前半段，避免块边界留下孤立 `\r` 污染 data:。
 * @param buffer 上一块归一化后的文本缓冲
 * @param pendingCR 上一块末尾是否暂存了孤立 `\r`
 * @param text 本块解码出的文本
 * @returns 新的文本缓冲与是否暂存末尾 `\r`
 */
export function appendSseText(
  buffer: string,
  pendingCR: boolean,
  text: string
): { buffer: string; pendingCR: boolean } {
  const combined = (pendingCR ? '\r' : '') + text;
  const holdCR = combined.endsWith('\r');
  const complete = holdCR ? combined.slice(0, -1) : combined;
  return { buffer: buffer + complete.replace(/\r\n|\r/g, '\n'), pendingCR: holdCR };
}

/** 按 connectionId 推送事件到对应渲染窗口 */
function emit(connectionId: string, payload: Omit<SseEvent, 'connectionId'>): void {
  const conn = connections.get(connectionId);
  if (!conn || conn.target.isDestroyed()) return;
  conn.target.send(IpcChannels.SSE_EVENT, { connectionId, ...payload });
}

/** 按 SSE 协议解析单个事件块（event:/data: 行，空行分隔） */
function parseSseBlock(block: string): SseEvent['message'] | null {
  const lines = block.split(/\r?\n/);
  let event = 'message';
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  return { event, data: data.join('\n'), time: Date.now() };
}

/** 关闭并清理指定连接 */
function closeConnection(connectionId: string): void {
  const conn = connections.get(connectionId);
  if (conn) {
    conn.controller.abort();
    connections.delete(connectionId);
  }
}

/**
 * 流式读取响应体，按 SSE 协议分块转发到渲染进程。
 * 保持最后一个不完整块，等待后续数据补齐。
 * 所有事件经 emitCurrent 发送：仅当 connectionId 仍指向本连接时才推送，
 * 避免重连竞态中旧连接的收尾事件（closed/error）误发到新连接。
 */
async function runStream(
  connectionId: string,
  url: string,
  headers: KeyValuePair[],
  controller: AbortController
): Promise<void> {
  /** 仅当仍为本连接时推送事件（防重连竞态误发） */
  const emitCurrent = (payload: Omit<SseEvent, 'connectionId'>): void => {
    const conn = connections.get(connectionId);
    if (conn && conn.controller === controller) {
      conn.target.send(IpcChannels.SSE_EVENT, { connectionId, ...payload });
    }
  };

  /** 解析一段完整文本中的全部事件块并推送 */
  const flushBlocks = (chunk: string): void => {
    for (const block of chunk.split(/\r?\n\r?\n/)) {
      const message = parseSseBlock(block);
      if (message) emitCurrent({ status: 'open', message });
    }
  };

  const headerRecord: Record<string, string> = {};
  for (const h of headers) {
    if (h.enabled && h.key.trim() !== '') headerRecord[h.key] = h.value;
  }

  try {
    // 统一出网入口：SSE 服务端位于代理之后时，直连必然连不上
    const res = await proxyFetch(url, { headers: headerRecord, signal: controller.signal });
    if (!res.ok || !res.body) {
      emitCurrent({
        status: 'error',
        error: `连接失败：HTTP ${res.status} ${res.statusText}`
      });
      return;
    }
    emitCurrent({ status: 'open' });

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let pendingCR = false;
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // 累计输出上限：超出即中止读取并通知（防服务端无限流/大事件块拖垮内存）
      totalBytes += value.byteLength;
      if (totalBytes > MAX_SSE_OUTPUT_BYTES) {
        emitCurrent({
          status: 'error',
          error: `SSE 输出超过 ${MAX_SSE_OUTPUT_BYTES / 1024 / 1024}MB 上限，已停止接收`
        });
        await reader.cancel();
        return;
      }
      // 跨块归一化 CRLF → LF，保证 \n\n 空行分隔对 CRLF 事件流同样可靠
      const appended = appendSseText(buffer, pendingCR, decoder.decode(value, { stream: true }));
      buffer = appended.buffer;
      pendingCR = appended.pendingCR;
      const idx = buffer.lastIndexOf('\n\n');
      if (idx >= 0) {
        flushBlocks(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    }
    // 尾部残块：末尾暂存的孤立 \r 在此收尾为换行
    if (pendingCR) buffer += '\n';
    if (buffer.trim()) flushBlocks(buffer);
    emitCurrent({ status: 'closed' });
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      // 用户主动停止：仅当仍为本连接（未重连）时通知关闭
      emitCurrent({ status: 'closed' });
    } else {
      emitCurrent({ status: 'error', error: messageOfCause(error) });
    }
  } finally {
    // 仅当仍是本连接时清理：避免重连竞态中旧连接的 finally 误删新连接
    const conn = connections.get(connectionId);
    if (conn && conn.controller === controller) {
      connections.delete(connectionId);
    }
  }
}

/**
 * SSE 客户端能力（主进程 fetch 流式转发，规避渲染进程 CORS）。
 * 每个面板独立 connectionId，多标签互不干扰；事件经 sse:event 推送。
 */
export function registerSseHandlers(): void {
  // 渲染上下文失效（关窗 / 整页刷新 / 渲染进程崩溃）时清理其所有 SSE 连接：
  // SSE 是长连接 fetch，刷新后旧连接不可寻址（connectionId 每次挂载新生成），
  // 只挂 'destroyed' 会让它一直持有连接直到窗口关闭。
  onRendererContextLost((contents) => {
    for (const [id, conn] of connections) {
      if (conn.target === contents) {
        conn.controller.abort();
        connections.delete(id);
      }
    }
  });

  // 应用退出前的清理窗口内中止全部 SSE 流（长连接 fetch，与 WebSocket 同理不靠进程退出兜底）
  registerQuitCleanup(() => {
    for (const [id, conn] of connections) {
      conn.controller.abort();
      connections.delete(id);
    }
  });

  ipcMain.handle(
    IpcChannels.SSE_CONNECT,
    (event, url: unknown, headers: unknown, connectionId: unknown) => {
      // 闭包捕获目标窗口：校验失败等早期分支不依赖 connections map（尚未写入时 emit 会静默丢弃）
      const target = event.sender;
      const fail = (message: string): { ok: false; error: string } => {
        if (!target.isDestroyed()) {
          target.send(IpcChannels.SSE_EVENT, {
            connectionId: typeof connectionId === 'string' ? connectionId : '',
            status: 'error',
            error: message,
            time: Date.now()
          });
        }
        return { ok: false, error: message };
      };
      // 参数校验：可信来源 + url/headers/connectionId 类型与长度
      if (!isTrustedSender(event)) return fail('拒绝访问：来源不可信');
      if (
        typeof url !== 'string' ||
        url.length === 0 ||
        url.length > MAX_SSE_URL_LEN ||
        !isValidConnId(connectionId) ||
        !isValidHeaders(headers)
      ) {
        return fail('无效的连接参数');
      }
      // 关闭同 id 的旧连接（重连场景）
      closeConnection(connectionId);

      let safeUrl: string;
      try {
        // SSRF 纵深防御：仅允许 http/https 目标
        safeUrl = assertSafeRequestUrl(url, 'http');
      } catch (error) {
        return fail(messageOfCause(error));
      }

      const controller = new AbortController();
      connections.set(connectionId, { controller, target });
      emit(connectionId, { status: 'connecting' });
      // 流式转发异步执行，invoke 立即返回（渲染层通过事件接收结果）
      void runStream(connectionId, safeUrl, headers, controller);
      return { ok: true };
    }
  );

  ipcMain.handle(IpcChannels.SSE_CLOSE, (_event, connectionId: unknown) => {
    if (!isValidConnId(connectionId)) return;
    closeConnection(connectionId);
  });
}
