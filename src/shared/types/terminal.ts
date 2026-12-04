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
  /**
   * 断线自动重连（未设置 = 开启）。
   * 默认开启的理由：SSH 断线多为网络抖动/服务端重启，用户期望的是「自己好起来」；
   * 显式设为 false 用于「我要自己判断何时重连」的运维场景（如正在排查服务端故障）。
   */
  autoReconnect?: boolean;
  /** 所属侧栏分组 id（未设置 = 「未分组」；旧配置无该字段，按未分组展示） */
  groupId?: string;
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
  /**
   * data=终端输出；error=错误信息；exit=会话退出；sftp-progress=SFTP 传输进度；
   * reconnecting=自动重连进行中（data 为 SshReconnectState 的 JSON 串）；
   * reconnected=自动重连成功（终端输出已重新挂载）；
   * reconnect-failed=达到重试上限已放弃（data 为失败原因）
   */
  type:
    | 'data'
    | 'error'
    | 'exit'
    | 'sftp-progress'
    | 'reconnecting'
    | 'reconnected'
    | 'reconnect-failed';
  data?: string;
  time: number;
}

/**
 * 端口转发类型（对齐 ssh 的 -L / -R / -D）：
 * - local：本机监听，流量经 SSH 送到远端目标（最常用——访问跳板机后面的内网服务）
 * - remote：远端监听，流量回传到本机目标（把本地服务反向暴露给远端）
 * - dynamic：本机监听为 SOCKS5 代理，目标地址由客户端请求动态指定
 */
export type SshForwardType = 'local' | 'remote' | 'dynamic';

/** 端口转发规则（可保存，并随连接自动建立） */
export interface SshForwardRule {
  id: string;
  /** 规则名（面板展示） */
  name: string;
  type: SshForwardType;
  /** 监听地址（local/dynamic 指本机，remote 指远端）；默认 127.0.0.1 */
  bindHost: string;
  /** 监听端口；0 = 由系统分配空闲端口（仅 local / dynamic 支持） */
  bindPort: number;
  /** 目标地址（local 为远端目标，remote 为本机目标；dynamic 留空由请求指定） */
  targetHost: string;
  targetPort: number;
}

/** 转发运行状态（面板展示） */
export interface SshForwardStatus {
  rule: SshForwardRule;
  /** active=运行中；error=启动失败或已中断 */
  state: 'active' | 'error';
  /** 实际监听端口（bindPort 为 0 时为系统分配值） */
  boundPort: number;
  /** 累计接受的连接数 */
  connections: number;
  error?: string;
}

/** 端口转发启动结果 */
export interface SshForwardResult {
  ok: boolean;
  status?: SshForwardStatus;
  error?: string;
}

/** 自动重连状态（SshEvent.type='reconnecting' 时 data 为该结构的 JSON 串） */
export interface SshReconnectState {
  /** 第几次重试（从 1 开始） */
  attempt: number;
  /** 距下次重试的毫秒数 */
  delayMs: number;
}
