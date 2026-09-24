/** SSH 认证方式 */
export type SshAuthType = 'password' | 'privateKey';

/**
 * 主机公钥校验策略。
 * - accept-new（默认）：TOFU（首次使用即信任）——首次连接记录指纹，之后必须一致；
 *   不一致时拒绝连接（服务器重装/换密钥，或中间人攻击，须用户显式确认）
 * - off：不校验主机公钥（历史行为；仅用于一次性调试或已知风险环境）
 */
export type SshHostKeyPolicy = 'accept-new' | 'off';

/** SSH 跳板机（堡垒机）配置：先连跳板机，再经它转发到目标主机（企业生产环境的标准入口） */
export interface SshJumpConfig {
  host: string;
  port: number;
  user: string;
  authType: SshAuthType;
  /** 密码 / 私钥口令（enc: 密文） */
  password: string;
  /** 私钥内容（enc: 密文） */
  privateKey: string;
}

/** SSH 连接配置（可保存到本地；密码/私钥用 safeStorage 加密存储） */
export interface SshConnectionConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  authType: SshAuthType;
  /** 密码认证的密码 / 私钥口令（可选） */
  password: string;
  /** 私钥内容（privateKey 认证时使用） */
  privateKey: string;
  /** 主机公钥校验策略（未设置 = accept-new，与安全默认一致） */
  hostKeyPolicy?: SshHostKeyPolicy;
  /** 跳板机配置（未设置 = 直连目标主机） */
  jump?: SshJumpConfig;
}

/** 已知主机公钥记录（按 host:port 索引；值是 SHA256 指纹，形如 SHA256:xxxx） */
export type SshKnownHosts = Record<string, string>;

/** 主机公钥不匹配时的诊断信息（主进程 → 渲染层，供「信任新指纹」交互展示） */
export interface SshHostKeyMismatch {
  host: string;
  port: number;
  /** 已记录的指纹 */
  known: string;
  /** 本次服务端实际提供的指纹 */
  actual: string;
}

/** SSH 连接测试 / 建立结果 */
export interface SshConnectResult {
  ok: boolean;
  error?: string;
  /** 因主机公钥指纹不一致而失败时的详情（渲染层据此提供「信任新指纹」入口） */
  hostKeyMismatch?: SshHostKeyMismatch;
}

/** SFTP 目录条目 */
export interface SftpItem {
  name: string;
  /** 完整远程路径 */
  path: string;
  isDirectory: boolean;
  size: number;
  /** 修改时间（ms） */
  mtime: number;
  /** 权限字符串（如 drwxr-xr-x），可为空 */
  mode?: string;
}

/** SFTP 操作通用结果（data 随操作类型变化） */
export interface SftpResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** SFTP 传输进度（type='sftp-progress' 时 data 为该结构的 JSON 串） */
export interface SftpProgress {
  /** upload=上传；download=下载 */
  kind: 'upload' | 'download';
  /** 正在传输的文件名 */
  fileName: string;
  /** 已传输字节数 */
  transferred: number;
  /** 文件总字节数（可能为 0 = 未知） */
  total: number;
}

/** SSH 会话事件（主进程 → 渲染进程） */
export interface SshEvent {
  /** 事件所属连接 id */
  connId: string;
  /** data=终端输出；error=错误信息；exit=会话退出；sftp-progress=SFTP 传输进度 */
  type: 'data' | 'error' | 'exit' | 'sftp-progress';
  data?: string;
  time: number;
}
