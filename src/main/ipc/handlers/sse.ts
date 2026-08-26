import { app, ipcMain, webContents, type WebContents } from 'electron';
import { IpcChannels, type KeyValuePair, type SseEvent } from '@shared/types';
import { assertSafeRequestUrl } from '../trust';
import { messageOfCause } from './api';

/** 活跃的 SSE 连接（connectionId → 控制句柄） */
const connections = new Map<string, { controller: AbortController; target: WebContents }>();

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
    const res = await fetch(url, { headers: headerRecord, signal: controller.signal });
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
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // 归一化 CRLF → LF，保证 \n\n 空行分隔对 CRLF 事件流同样可靠
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      const idx = buffer.lastIndexOf('\n\n');
      if (idx >= 0) {
        flushBlocks(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    }
    // 尾部残块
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
  // 窗口销毁时清理其所有 SSE 连接，避免连接泄漏（对已有及新建 webContents 挂钩）
  const hookDestroyed = (contents: WebContents) => {
    contents.once('destroyed', () => {
      for (const [id, conn] of connections) {
        if (conn.target === contents) {
          conn.controller.abort();
          connections.delete(id);
        }
      }
    });
  };
  for (const wc of webContents.getAllWebContents()) hookDestroyed(wc);
  app.on('web-contents-created', (_event, wc) => hookDestroyed(wc));

  ipcMain.handle(
    IpcChannels.SSE_CONNECT,
    (event, url: string, headers: KeyValuePair[], connectionId: string) => {
      // 闭包捕获目标窗口：校验失败等早期分支不依赖 connections map（尚未写入时 emit 会静默丢弃）
      const target = event.sender;
      // 关闭同 id 的旧连接（重连场景）
      closeConnection(connectionId);

      let safeUrl: string;
      try {
        // SSRF 纵深防御：仅允许 http/https 目标
        safeUrl = assertSafeRequestUrl(url, 'http');
      } catch (error) {
        // 校验失败：用闭包 target 直接推送错误事件（参照 websocket.ts 的写法），
        // 渲染层 connectSse 返回 !ok 时也能兜底同步状态
        const message = messageOfCause(error);
        if (!target.isDestroyed()) {
          target.send(IpcChannels.SSE_EVENT, {
            connectionId,
            status: 'error',
            error: message,
            time: Date.now()
          });
        }
        return { ok: false, error: message };
      }

      const controller = new AbortController();
      connections.set(connectionId, { controller, target });
      emit(connectionId, { status: 'connecting' });
      // 流式转发异步执行，invoke 立即返回（渲染层通过事件接收结果）
      void runStream(connectionId, safeUrl, headers, controller);
      return { ok: true };
    }
  );

  ipcMain.handle(IpcChannels.SSE_CLOSE, (_event, connectionId: string) => {
    closeConnection(connectionId);
  });
}
