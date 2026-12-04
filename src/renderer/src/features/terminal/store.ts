import type { SshConnectionConfig, SshJumpConfig } from '@shared/types';
import { createConnectionStore } from '@/utils/connectionStore';
import { createConnectionGroupStore } from '@/utils/connectionGroups';

/** SSH 连接配置持久化键 */
const STORAGE_KEY = 'yolen.ssh.connections';
/** 连接配置变更事件（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:ssh-connections-changed';
/** 运行时连接池变更事件（连接建立/断开/掉线 → 侧栏状态点刷新；detail = 变化的连接 id） */
const STATE_EVENT = 'yolen:ssh-state-changed';
/** 连接重连事件（编辑保存后重连成功/失败 → 会话视图重新校验连接状态；detail = 连接 id） */
const RECONNECTED_EVENT = 'yolen:ssh-reconnected';

const store = createConnectionStore<SshConnectionConfig>({
  storageKey: STORAGE_KEY,
  changeEvent: CHANGE_EVENT,
  stateEvent: STATE_EVENT
});

/** 读取全部已保存 SSH 连接 */
export function loadSshConnections(): SshConnectionConfig[] {
  return store.loadAll();
}

/** 按 id 读取连接配置 */
export function loadSshConnection(id: string): SshConnectionConfig | undefined {
  return store.loadById(id);
}

/** 新增或更新连接配置（upsert） */
export function saveSshConnection(config: SshConnectionConfig): void {
  store.save(config);
}

/** 删除连接配置；若为当前连接则清除运行状态 */
export function deleteSshConnection(id: string): void {
  store.remove(id);
}

/** 订阅连接配置变更，返回取消订阅函数 */
export function subscribeSshConnections(listener: () => void): () => void {
  return store.subscribeChanges(listener);
}

/** 生成连接 id */
export function createSshId(): string {
  return store.createId('ssh');
}

/** 创建空白 SSH 连接配置（默认 localhost:22 root；主机公钥校验默认开启 TOFU） */
export function createBlankSshConfig(): SshConnectionConfig {
  return {
    id: createSshId(),
    name: '',
    host: 'localhost',
    port: 22,
    user: 'root',
    authType: 'password',
    password: '',
    privateKey: '',
    hostKeyPolicy: 'accept-new'
  };
}

/** 创建空白跳板机配置（主机留空待填；凭据字段与目标主机同构） */
export function createBlankJumpConfig(): SshJumpConfig {
  return {
    host: '',
    port: 22,
    user: 'root',
    authType: 'password',
    password: '',
    privateKey: ''
  };
}

/** 已建立连接的 id 集合（主进程连接池镜像：多会话下多个连接可同时在线，状态点不互斥） */
let connectedIds = new Set<string>();

/** 某连接是否已建立（侧栏状态点 / 会话视图「已连接」判断的单一来源） */
export function isSshConnectedLocal(id: string): boolean {
  return connectedIds.has(id);
}

/** 登记连接成功（connectSsh ok 后立即调用，消除推送到达前的竞态；等幂） */
export function markSshConnected(id: string): void {
  if (connectedIds.has(id)) return;
  connectedIds = new Set(connectedIds).add(id);
  window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: id }));
}

/** 移除连接登记（disconnectSsh 后调用；等幂） */
export function markSshDisconnected(id: string): void {
  if (!connectedIds.has(id)) return;
  const next = new Set(connectedIds);
  next.delete(id);
  connectedIds = next;
  window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: id }));
}

/**
 * 用主进程推送/拉取的连接池整体替换本地镜像（有差异才广播）。
 * 按差异逐个派发事件（detail = 变化的 id），供订阅方定向响应「本连接连上/断开」。
 */
export function replaceSshConnectedIds(ids: string[]): void {
  const next = new Set(ids);
  const changed = new Set<string>();
  for (const id of next) {
    if (!connectedIds.has(id)) changed.add(id);
  }
  for (const id of connectedIds) {
    if (!next.has(id)) changed.add(id);
  }
  if (changed.size === 0) return;
  connectedIds = next;
  for (const id of changed) {
    window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: id }));
  }
}

/** 模块挂载时从主进程拉取已建立连接（渲染层 HMR 重载后补齐状态） */
export async function refreshSshConnectedIds(): Promise<void> {
  try {
    replaceSshConnectedIds(await window.yolen.listSshConnected());
  } catch {
    // 拉取失败保持现状
  }
}

/** 订阅运行时连接池变更（listener 收到变化的连接 id），返回取消订阅函数 */
export function subscribeSshState(listener: (id: string) => void): () => void {
  const handler = (e: Event) => {
    listener((e as CustomEvent<string>).detail);
  };
  window.addEventListener(STATE_EVENT, handler);
  return () => window.removeEventListener(STATE_EVENT, handler);
}

/**
 * 通知某连接的会话视图：连接刚被重新建立（编辑保存后自动重连）。
 * 编辑场景下主进程 destroyConnection 静默销毁旧 shell 且不推 exit 事件，
 * 会话视图收不到断线信号会假死（显示已连接但终端不响应），据此事件重新校验并重启 shell。
 * 成功 → 视图检测到已连接并重启 shell；失败 → 视图显示「已断开」。
 */
export function notifySshReconnected(connId: string): void {
  window.dispatchEvent(new CustomEvent(RECONNECTED_EVENT, { detail: connId }));
}

/** 订阅连接重连事件（listener 收到连接 id），返回取消订阅函数 */
export function subscribeSshReconnected(listener: (connId: string) => void): () => void {
  const handler = (e: Event) => {
    listener((e as CustomEvent<string>).detail);
  };
  window.addEventListener(RECONNECTED_EVENT, handler);
  return () => window.removeEventListener(RECONNECTED_EVENT, handler);
}

/* ================= 侧栏分组（连接按分组展示；未设置 groupId = 未分组） ================= */

/** SSH 连接的分组 store（侧栏构建、右键弹窗与配置迁移共用） */
export const sshGroups = createConnectionGroupStore<SshConnectionConfig>({
  storageKey: 'yolen.ssh.groups',
  changeEvent: 'yolen:ssh-groups-changed',
  connections: { loadAll: loadSshConnections, save: saveSshConnection }
});
