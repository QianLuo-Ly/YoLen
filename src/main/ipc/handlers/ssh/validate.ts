/**
 * 职责：SSH/SFTP IPC 参数校验（纯函数，无 electron/ssh2 依赖，可单测）。
 * 约束：五项校验（类型 / 长度上限 / 数值范围 / 白名单 / 结构），与 db 模块 validate.ts
 *       同模式；覆盖 connId、远程路径、连接配置（目标主机 / 跳板机 / 主机公钥策略）。
 */

import type { SshConnectionConfig } from '@shared/types';

/** 连接 id 长度上限（连接配置 id 形如 "ssh_<uuid>"，≤64；留足余量） */
export const MAX_CONN_ID_LEN = 128;
/** 远程路径长度上限（POSIX PATH_MAX 通常 4096） */
export const MAX_REMOTE_PATH_LEN = 4096;
/** 连接配置字符串字段长度上限（id/name/host/user） */
export const MAX_FIELD_LEN = 512;
/** 密码/私钥口令长度上限（含 enc: 密文形态；凭据密文上限 1.4MB） */
export const MAX_SECRET_LEN = Math.round(1.4 * 1024 * 1024);
/** 私钥内容长度上限（OpenSSH 私钥通常 <8KB，留足多密钥/注释余量） */
export const MAX_PRIVATE_KEY_LEN = 64 * 1024;

/**
 * 连接 id 校验：非空字符串且长度受限。
 * connId 仅作主进程连接 Map 的 key，但按 IPC 校验规范统一校验类型与长度，
 * 防被攻陷渲染层灌入超长/非预期类型参数。
 */
export function isValidConnId(connId: unknown): connId is string {
  return typeof connId === 'string' && connId.length > 0 && connId.length <= MAX_CONN_ID_LEN;
}

/**
 * 远程路径校验：字符串、长度受限、无 NUL、`..` 段一律拒绝。
 * 空串在列目录等场景按根目录处理（调用方决定是否放行）；`..` 段会让新建/重命名/读取
 * 绕出当前目录，因此即使路径合法也不能含它们。
 */
export function isValidRemotePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > MAX_REMOTE_PATH_LEN) return false;
  if (path.includes('\0')) return false;
  return !path.split(/[/\\]/).includes('..');
}

/** 取远程路径最后一段名称；尾部分隔符按空名处理 */
export function remoteNameOf(path: string): string {
  if (path.endsWith('/') || path.endsWith('\\')) return '';
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return path.slice(slash + 1);
}

/**
 * 单个远程名称（目录名 / 新文件名）校验：拒绝空名、路径分隔符、`..`、`.` 与 NUL。
 * 供新建目录与重命名在拼接完整路径前校验，避免名称本身携带穿越段。
 */
export function isValidRemoteName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_REMOTE_PATH_LEN &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0') &&
    name !== '.' &&
    name !== '..'
  );
}

/** SSH 端点（目标主机与跳板机共用同一套字段与约束） */
export type SshEndpoint = Pick<
  SshConnectionConfig,
  'host' | 'port' | 'user' | 'authType' | 'password' | 'privateKey'
>;

/** 主机公钥校验策略白名单（未设置合法 = accept-new） */
const HOST_KEY_POLICIES = new Set(['accept-new', 'off']);

function isStr(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max;
}

/**
 * 单个端点的字段校验：端口 1-65535 整数、字符串字段有限长度、认证方式白名单。
 * 跳板机是独立主机，字段约束与目标主机完全一致——各写一份必然漂移，故共用本函数。
 */
export function isValidEndpoint(endpoint: SshEndpoint | undefined | null): boolean {
  if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) return false;
  return (
    isStr(endpoint.host, MAX_FIELD_LEN) &&
    isStr(endpoint.user, MAX_FIELD_LEN) &&
    isStr(endpoint.password, MAX_SECRET_LEN) &&
    isStr(endpoint.privateKey, MAX_PRIVATE_KEY_LEN) &&
    Number.isInteger(endpoint.port) &&
    endpoint.port >= 1 &&
    endpoint.port <= 65535 &&
    (endpoint.authType === 'password' || endpoint.authType === 'privateKey')
  );
}

/**
 * 校验连接配置形状。
 * 目标主机与跳板机走同一套端点校验；hostKeyPolicy 走白名单，未设置合法（等价 accept-new）。
 */
export function isValidSshConfig(config: SshConnectionConfig): boolean {
  if (!config || typeof config !== 'object') return false;
  if (!isValidConnId(config.id) || config.id.length > MAX_FIELD_LEN) return false;
  if (!isStr(config.name, MAX_FIELD_LEN)) return false;
  if (!isValidEndpoint(config)) return false;
  const policy = config.hostKeyPolicy;
  if (policy !== undefined && policy !== null && !HOST_KEY_POLICIES.has(policy)) return false;
  // 自动重连开关：未设置合法（等价开启），设置则必须是布尔（防 'false' 这类字符串被当成真值）
  if (config.autoReconnect !== undefined && typeof config.autoReconnect !== 'boolean') return false;
  if (config.jump !== undefined && config.jump !== null) {
    if (typeof config.jump !== 'object' || Array.isArray(config.jump)) return false;
    if (!isValidEndpoint(config.jump)) return false;
  }
  return true;
}
