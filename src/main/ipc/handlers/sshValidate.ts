/**
 * SSH/SFTP IPC 参数校验（纯函数，无 electron/ssh2 依赖，可单测）。
 * 与 db 模块 validate.ts 同模式：handler 内按 AGENTS.md §5.2 五项校验
 * （类型 / 长度上限 / 数值范围 / 白名单 / 结构），本文件收敛 connId 与远程路径两类通用参数。
 */

/** 连接 id 长度上限（连接配置 id 形如 "ssh_<uuid>"，≤64；留足余量） */
export const MAX_CONN_ID_LEN = 128;
/** 远程路径长度上限（POSIX PATH_MAX 通常 4096） */
export const MAX_REMOTE_PATH_LEN = 4096;

/**
 * 连接 id 校验：非空字符串且长度受限。
 * connId 仅作主进程连接 Map 的 key，但按 IPC 校验规范统一校验类型与长度，
 * 防被攻陷渲染层灌入超长/非预期类型参数。
 */
export function isValidConnId(connId: unknown): connId is string {
  return typeof connId === 'string' && connId.length > 0 && connId.length <= MAX_CONN_ID_LEN;
}

/**
 * 远程路径校验：字符串且长度受限。
 * 空串在列目录等场景按根目录处理（调用方决定是否放行），本函数只约束类型与长度。
 */
export function isValidRemotePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= MAX_REMOTE_PATH_LEN;
}
