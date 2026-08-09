import type { SshConnectionConfig } from '@shared/types';
import { createConnectionStore } from '@/utils/connectionStore';

/** SSH 连接配置持久化键 */
const STORAGE_KEY = 'yolen.ssh.connections';
/** 连接配置变更事件（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:ssh-connections-changed';
/** 运行时连接状态变更事件（当前连接 id 变化） */
const STATE_EVENT = 'yolen:ssh-state-changed';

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

/** 创建空白 SSH 连接配置（默认 localhost:22 root） */
export function createBlankSshConfig(): SshConnectionConfig {
  return {
    id: createSshId(),
    name: '',
    host: 'localhost',
    port: 22,
    user: 'root',
    authType: 'password',
    password: '',
    privateKey: ''
  };
}

/** 当前已连接的配置 id */
export function getCurrentSshId(): string | null {
  return store.getCurrentId();
}

/**
 * 透传连接配置（不再在渲染层解密）。
 * 密码/私钥的 enc: 密文由主进程在建立连接时解密（src/main/ipc/handlers/ssh.ts resolveSecret），
 * 渲染层不接触明文，防 XSS 窃取口令/私钥。
 */
export function resolveSshConfig(config: SshConnectionConfig): SshConnectionConfig {
  return config;
}

/** 设置/清除当前连接，并通知订阅者（侧栏状态点联动） */
export function setCurrentSshId(id: string | null): void {
  store.setCurrentId(id);
}

/** 订阅运行时连接状态变更 */
export function subscribeSshState(listener: () => void): () => void {
  return store.subscribeState(listener);
}
