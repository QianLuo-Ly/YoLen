import type { SshEvent } from '@shared/types';

type SshEventListener = (event: SshEvent) => void;

/**
 * SSH 事件总线：全应用只保留**一个** IPC 监听，按 connId 索引分发。
 *
 * 为什么需要它：终端标签、会话视图、SFTP 面板、转发面板各自订阅 ssh:event，
 * 而每条事件只属于一个连接。直连 IPC 时 n 个标签要挂 2n~3n 个 ipcRenderer 监听，
 * 每条输出（合并后仍可每帧一条）都要在所有监听里跑一遍再靠 `connId !== connId` 丢弃。
 * 5 个标签就会越过 Electron EventEmitter 默认 10 个监听的阈值。
 *
 * 这里把订阅收敛成「一个 IPC 监听 + connId → 监听者集合」，单条事件只回调该连接的
 * 订阅者，其余标签完全不被惊动。
 */
const listenersByConn = new Map<string, Set<SshEventListener>>();
let ipcUnsubscribe: (() => void) | null = null;

function dispatch(event: SshEvent): void {
  const listeners = listenersByConn.get(event.connId);
  if (!listeners) return;
  // 订阅者在回调里退订自己是合法操作（Set 迭代中删除当前项安全），
  // 但不能让某一个订阅者抛错打断其余订阅者
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      console.error('[sshEventBus] 订阅者处理事件异常:', error);
    }
  }
}

/**
 * 订阅某连接的 SSH 事件。返回退订函数（必须由调用方在卸载时调用）。
 * 首个订阅建立时挂上唯一的 IPC 监听，最后一个订阅退出时摘除——不常驻空监听。
 */
export function subscribeSshEvent(connId: string, listener: SshEventListener): () => void {
  let listeners = listenersByConn.get(connId);
  if (!listeners) {
    listeners = new Set();
    listenersByConn.set(connId, listeners);
  }
  listeners.add(listener);
  ipcUnsubscribe ??= window.yolen.onSshEvent(dispatch);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = listenersByConn.get(connId);
    if (!current) return;
    current.delete(listener);
    if (current.size > 0) return;
    listenersByConn.delete(connId);
    if (listenersByConn.size === 0 && ipcUnsubscribe) {
      ipcUnsubscribe();
      ipcUnsubscribe = null;
    }
  };
}
