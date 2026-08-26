import { app, ipcMain, webContents, type WebContents } from 'electron';
import { IpcChannels, type WebSocketEvent } from '@shared/types';
import { assertSafeRequestUrl } from '../trust';
import { messageOfCause } from './api';

/** 活跃的 WebSocket 连接（connectionId → 连接实例 + 目标窗口） */
const sockets = new Map<string, { socket: WebSocket; target: WebContents }>();

/** 二进制帧摘要：标注类型与字节数，避免 [object Blob] 等无用输出 */
function describeBinaryFrame(data: unknown): string {
  const kind =
    data instanceof ArrayBuffer ? 'ArrayBuffer' : data instanceof Blob ? 'Blob' : '二进制';
  const bytes =
    data instanceof ArrayBuffer
      ? data.byteLength
      : data instanceof Blob
        ? data.size
        : ArrayBuffer.isView(data)
          ? data.byteLength
          : 0;
  return `[二进制帧 ${kind} · ${bytes} 字节（未解析）]`;
}

/** 推送 WebSocket 事件到指定窗口（target 由事件闭包捕获，不依赖 map 存活） */
function emit(
  target: WebContents,
  connectionId: string,
  status: WebSocketEvent['status'],
  message?: string
): void {
  if (target.isDestroyed()) return;
  const payload: WebSocketEvent = { connectionId, status, message, time: Date.now() };
  target.send(IpcChannels.WS_EVENT, payload);
}

/** 关闭并清理指定连接（先通知渲染层，避免面板停留在「已连接」） */
function closeConnection(connectionId: string): void {
  const conn = sockets.get(connectionId);
  if (conn) {
    emit(conn.target, connectionId, 'closed');
    try {
      conn.socket.close();
    } catch {
      // 忽略关闭异常
    }
    sockets.delete(connectionId);
  }
}

/**
 * WebSocket 客户端能力（主进程维护连接，规避渲染进程浏览器限制）。
 * 每个面板独立 connectionId，多标签互不干扰；事件经 ws:event 推送。
 */
export function registerWebSocketHandlers(): void {
  // 窗口销毁时清理其所有 WebSocket 连接，避免连接泄漏（对已有及新建 webContents 挂钩）
  const hookDestroyed = (contents: WebContents) => {
    contents.once('destroyed', () => {
      for (const [id, conn] of sockets) {
        if (conn.target === contents) {
          try {
            conn.socket.close();
          } catch {
            // 忽略关闭异常
          }
          sockets.delete(id);
        }
      }
    });
  };
  for (const wc of webContents.getAllWebContents()) hookDestroyed(wc);
  app.on('web-contents-created', (_event, wc) => hookDestroyed(wc));

  ipcMain.handle(IpcChannels.WS_CONNECT, (event, url: string, connectionId: string) => {
    const target = event.sender;
    // 关闭同 id 的旧连接（重连场景）
    closeConnection(connectionId);
    emit(target, connectionId, 'connecting');

    let socket: WebSocket;
    try {
      // SSRF 纵深防御：仅允许 ws/wss 目标
      socket = new WebSocket(assertSafeRequestUrl(url, 'ws'));
    } catch (error) {
      emit(target, connectionId, 'error', messageOfCause(error));
      return;
    }
    sockets.set(connectionId, { socket, target });

    socket.onopen = () => emit(target, connectionId, 'open');
    socket.onmessage = (ev) => {
      // 文本帧原样转发；二进制帧（Blob/ArrayBuffer）标注未解析，避免 String 化输出 [object Blob]
      const data = typeof ev.data === 'string' ? ev.data : describeBinaryFrame(ev.data);
      emit(target, connectionId, 'open', data);
    };
    socket.onclose = () => {
      emit(target, connectionId, 'closed');
      // 仅当仍是本连接时清理，避免重连竞态误删新连接
      if (sockets.get(connectionId)?.socket === socket) {
        sockets.delete(connectionId);
      }
    };
    socket.onerror = () => emit(target, connectionId, 'error', 'WebSocket 连接错误');
  });

  ipcMain.handle(IpcChannels.WS_SEND, (_event, connectionId: string, data: string) => {
    const conn = sockets.get(connectionId);
    if (conn && conn.socket.readyState === WebSocket.OPEN) {
      conn.socket.send(data);
    }
  });

  ipcMain.handle(IpcChannels.WS_CLOSE, (_event, connectionId: string) => {
    closeConnection(connectionId);
  });
}
