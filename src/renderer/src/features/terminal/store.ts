import type { SshConnectionConfig } from '@shared/types';
import { persistLocal } from '@/utils/persist';

/** SSH 连接配置持久化键 */
const STORAGE_KEY = 'yolen.ssh.connections';
/** 连接配置变更事件（侧栏订阅刷新） */
const CHANGE_EVENT = 'yolen:ssh-connections-changed';
/** 运行时连接状态变更事件（当前连接 id 变化） */
const STATE_EVENT = 'yolen:ssh-state-changed';

/** 运行时：当前已连接的配置 id（内存态，应用重启后需重连） */
let currentSshId: string | null = null;

function readAll(): SshConnectionConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as SshConnectionConfig[];
  } catch {
    // 解析失败回退空列表
  }
  return [];
}

function persist(configs: SshConnectionConfig[]): void {
  persistLocal(STORAGE_KEY, JSON.stringify(configs));
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** 读取全部已保存 SSH 连接 */
export function loadSshConnections(): SshConnectionConfig[] {
  return readAll();
}

/** 按 id 读取连接配置 */
export function loadSshConnection(id: string): SshConnectionConfig | undefined {
  return readAll().find((c) => c.id === id);
}

/** 新增或更新连接配置（upsert） */
export function saveSshConnection(config: SshConnectionConfig): void {
  const configs = readAll();
  const index = configs.findIndex((c) => c.id === config.id);
  if (index >= 0) {
    configs[index] = config;
  } else {
    configs.push(config);
  }
  persist(configs);
}

/** 删除连接配置；若为当前连接则清除运行状态 */
export function deleteSshConnection(id: string): void {
  persist(readAll().filter((c) => c.id !== id));
  if (currentSshId === id) setCurrentSshId(null);
}

/** 订阅连接配置变更，返回取消订阅函数 */
export function subscribeSshConnections(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

/** 生成连接 id */
export function createSshId(): string {
  return `ssh_${crypto.randomUUID()}`;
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
  return currentSshId;
}

/**
 * 将可能含 enc: 加密前缀的连接配置解密为明文（用于建立连接）。
 * 保存时密码/私钥经 safeStorage 加密（enc: 前缀），
 * 应用重启后重连前必须先解密，否则密文会被直接发给服务器导致认证失败。
 */
export async function resolveSshConfig(config: SshConnectionConfig): Promise<SshConnectionConfig> {
  const decrypt = async (value: string): Promise<string> =>
    value.startsWith('enc:') ? window.yolen.decryptSecret(value) : value;
  const [password, privateKey] = await Promise.all([
    decrypt(config.password),
    decrypt(config.privateKey)
  ]);
  return { ...config, password, privateKey };
}

/** 设置/清除当前连接，并通知订阅者（侧栏状态点联动） */
export function setCurrentSshId(id: string | null): void {
  currentSshId = id;
  window.dispatchEvent(new CustomEvent(STATE_EVENT));
}

/** 订阅运行时连接状态变更 */
export function subscribeSshState(listener: () => void): () => void {
  window.addEventListener(STATE_EVENT, listener);
  return () => window.removeEventListener(STATE_EVENT, listener);
}
