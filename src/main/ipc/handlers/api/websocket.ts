import { ipcMain, type WebContents } from 'electron';
import { IpcChannels, type WebSocketEvent } from '@shared/types';
import { messageOfCause } from '@shared/utils';
import { assertSafeRequestUrl, isTrustedSender } from '../../security/trust';
import { onRendererContextLost, registerQuitCleanup } from '../../lifecycle';
import { getProxyDispatcher } from '../../../proxy';

/** 活跃的 WebSocket 连接（connectionId → 连接实例 + 目标窗口） */
const sockets = new Map<string, { socket: WebSocket; target: WebContents }>();

/** connectionId 长度上限（形如 ws_<uuid>，≤64；留足余量，防被攻陷渲染层灌入超长 key） */
const MAX_CONN_ID_LEN = 128;
/** 连接 URL 长度上限（AGENTS.md §5.2 普通字符串 1MB 内的合理 WebSocket URL 上限） */
const MAX_WS_URL_LEN = 8192;
/** 单帧发送文本长度上限（普通字符串 1MB，防无界数据灌入 socket） */
const MAX_FRAME_LEN = 1024 * 1024;
/**
 * 单条入向消息长度上限（与 SSE 单连接上限同量级）。
 * 此前入向消息完全没有长度约束——sse.ts 有累计上限、send 侧有 MAX_FRAME_LEN，
 * 唯独「服务端 → 渲染层」这一向是敞开的：异常/恶意服务端可推超大帧，
 * 整帧经 IPC 进入渲染层内存。超限丢弃并提示，不断开连接（单帧异常不该毁掉会话）。
 * 不设「累计」上限：WS 是长连接，累计封顶会在正常长会话中误杀连接（与 SSE 的一次性流不同）；
 * 渲染层 useBoundedMessages 负责条数裁剪。
 */
const MAX_INBOUND_MESSAGE_LEN = 1024 * 1024;

/** connectionId 参数校验：非空字符串且长度受限 */
function isValidConnId(connectionId: unknown): connectionId is string {
  return (
    typeof connectionId === 'string' &&
    connectionId.length > 0 &&
    connectionId.length <= MAX_CONN_ID_LEN
  );
}

/** 当前生效的代理 dispatcher 类型（由 getProxyDispatcher 推导，避免跨模块导出内部类型） */
type ProxyDispatcher = NonNullable<Awaited<ReturnType<typeof getProxyDispatcher>>>;

/**
 * 建立 WebSocket：启用代理时尝试经 dispatcher 走 CONNECT 隧道。
 * undici 的 WebSocket 支持 dispatcher 选项，但宿主实现可能来自其它来源（会忽略或拒绝它），
 * 因此构造失败即回退直连 —— WS 的代理支持属于尽力而为，
 * 绝不因为代理配置让「连接本身」建不起来（那是比不走代理严重得多的回归）。
 */
async function createSocket(url: string): Promise<WebSocket> {
  const dispatcher = await getProxyDispatcher();
  if (!dispatcher) return new WebSocket(url);
  try {
    const Ctor = WebSocket as unknown as new (
      target: string,
      options?: { dispatcher: ProxyDispatcher }
    ) => WebSocket;
    return new Ctor(url, { dispatcher });
  } catch {
    return new WebSocket(url);
  }
}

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
  // 渲染上下文失效（关窗 / 整页刷新 / 渲染进程崩溃）时清理其所有 WebSocket 连接。
  // 刷新场景尤其关键：connectionId 是每次挂载新生成的 UUID，旧连接刷新后不可寻址，
  // 只能等到窗口关闭才回收（反复刷新线性累积）。
  onRendererContextLost((contents) => {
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

  // 应用退出前的清理窗口内显式关闭全部 WebSocket（与 db/mq/ssh 对齐，
  // 不依赖进程退出兜底——quit 变慢时连接仍会活几秒）
  registerQuitCleanup(() => {
    for (const [id, conn] of sockets) {
      try {
        conn.socket.close();
      } catch {
        // 忽略关闭异常
      }
      sockets.delete(id);
    }
  });

  ipcMain.handle(IpcChannels.WS_CONNECT, async (event, url: unknown, connectionId: unknown) => {
    const target = event.sender;
    // 参数校验：可信来源 + url/connectionId 类型与长度（AGENTS.md §5.2）。
    // 校验失败时用原始 connectionId（若为字符串）推送 error，渲染层按 connectionId 过滤能收到。
    const rawConnId = typeof connectionId === 'string' ? connectionId : 'unknown';
    if (!isTrustedSender(event)) {
      emit(target, rawConnId, 'error', '拒绝访问：来源不可信');
      return;
    }
    if (
      typeof url !== 'string' ||
      url.length === 0 ||
      url.length > MAX_WS_URL_LEN ||
      !isValidConnId(connectionId)
    ) {
      emit(target, rawConnId, 'error', '无效的连接参数');
      return;
    }
    // 关闭同 id 的旧连接（重连场景）
    closeConnection(connectionId);
    emit(target, connectionId, 'connecting');

    let socket: WebSocket;
    try {
      // SSRF 纵深防御：仅允许 ws/wss 目标；createSocket 内部按代理配置决定是否走隧道
      socket = await createSocket(assertSafeRequestUrl(url, 'ws'));
    } catch (error) {
      emit(target, connectionId, 'error', messageOfCause(error));
      return;
    }
    // await 期间窗口已关闭/刷新：握手成功也无人认领（清理钩子遍历时条目尚未入表），
    // 直接丢弃，否则 socket 常驻到应用退出（同 ssh/index.ts 建连后的 isDestroyed 复查）
    if (target.isDestroyed()) {
      try {
        socket.close();
      } catch {
        // 忽略关闭异常
      }
      return;
    }
    // await 期间已有更新的同 id 连接入表（并发重连）：晚到者让位并自关，
    // 否则后 set 覆盖前 set，先到的 socket 脱表成孤儿、永远无法关闭
    if (sockets.has(connectionId)) {
      try {
        socket.close();
      } catch {
        // 忽略关闭异常
      }
      return;
    }
    sockets.set(connectionId, { socket, target });

    socket.onopen = () => emit(target, connectionId, 'open');
    socket.onmessage = (ev) => {
      // 文本帧原样转发；二进制帧（Blob/ArrayBuffer）标注未解析，避免 String 化输出 [object Blob]
      const data = typeof ev.data === 'string' ? ev.data : describeBinaryFrame(ev.data);
      // 单帧上限：超限丢弃并留痕（不断开连接，也不把超大帧转发进渲染层）
      // 注：字符串按 UTF-16 长度计（与 send 侧的 MAX_FRAME_LEN 判定方式一致），故文案用「字符」
      if (data.length > MAX_INBOUND_MESSAGE_LEN) {
        emit(
          target,
          connectionId,
          'open',
          `[帧过大已丢弃：${data.length} 字符，超过 ${MAX_INBOUND_MESSAGE_LEN / 1024 / 1024}M 字符上限]`
        );
        return;
      }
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

  ipcMain.handle(IpcChannels.WS_SEND, (_event, connectionId: unknown, data: unknown) => {
    // 参数校验：connectionId 合法 + 数据为有限长度字符串（防被攻陷渲染层灌入无界/非预期类型）
    if (!isValidConnId(connectionId) || typeof data !== 'string' || data.length > MAX_FRAME_LEN) {
      return;
    }
    const conn = sockets.get(connectionId);
    if (conn && conn.socket.readyState === WebSocket.OPEN) {
      conn.socket.send(data);
    }
  });

  ipcMain.handle(IpcChannels.WS_CLOSE, (_event, connectionId: unknown) => {
    if (!isValidConnId(connectionId)) return;
    closeConnection(connectionId);
  });
}
