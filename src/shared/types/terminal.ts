/** SSH 认证方式 */
export type SshAuthType = 'password' | 'privateKey';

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
}

/** SSH 连接测试 / 建立结果 */
export interface SshConnectResult {
  ok: boolean;
  error?: string;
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
  /** data=终端输出；status=连接/会话状态；error=错误信息；exit=会话退出；sftp-progress=SFTP 传输进度 */
  type: 'data' | 'status' | 'error' | 'exit' | 'sftp-progress';
  data?: string;
  time: number;
}
