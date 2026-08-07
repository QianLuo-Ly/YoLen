import type { RuntimeInfo } from './runtime';

/** IPC 通道名：集中管理，渲染进程与主进程共用 */
export const IpcChannels = {
  /** 获取应用信息（版本 / 平台 / 运行时版本） */
  APP_GET_INFO: 'app:get-info',
  /** 获取更新日志（CHANGELOG.md 内容） */
  APP_GET_CHANGELOG: 'app:get-changelog',
  /** 更新 Windows 系统窗口按钮 overlay 配色（跟随主题切换） */
  WINDOW_SET_TITLEBAR_THEME: 'window:set-titlebar-theme',
  // 通用键值存储（主进程 userData 文件，跨端口/打包后持久）
  STORE_LOAD: 'store:load',
  STORE_SAVE: 'store:save',
  /** 发送 HTTP 请求（主进程执行，规避 CORS） */
  API_SEND_REQUEST: 'api:send-request',
  /** 导出请求到 JSON 文件（保存对话框） */
  API_EXPORT_REQUEST: 'api:export-request',
  /** 从 JSON 文件导入请求（打开对话框） */
  API_IMPORT_REQUEST: 'api:import-request',
  /** 建立 WebSocket 连接（主进程维护连接，规避浏览器限制） */
  WS_CONNECT: 'ws:connect',
  /** 通过已建立的 WebSocket 发送消息 */
  WS_SEND: 'ws:send',
  /** 关闭 WebSocket 连接 */
  WS_CLOSE: 'ws:close',
  /** 主进程 → 渲染进程：WebSocket 状态/消息事件推送 */
  WS_EVENT: 'ws:event',
  /** 建立 SSE 连接（主进程 fetch 流式转发，规避 CORS） */
  SSE_CONNECT: 'sse:connect',
  /** 关闭 SSE 连接 */
  SSE_CLOSE: 'sse:close',
  /** 主进程 → 渲染进程：SSE 状态/消息事件推送 */
  SSE_EVENT: 'sse:event',
  /** 测试数据库连接 */
  DB_TEST: 'db:test',
  /** 下载/就绪数据库驱动到统一管理目录 */
  DB_ENSURE_DRIVER: 'db:ensure-driver',
  /** 列出已安装的数据库驱动 */
  DB_LIST_DRIVERS: 'db:list-drivers',
  /** 列出连接下的数据库 */
  DB_LIST_DATABASES: 'db:list-databases',
  /** 列出数据库下的表 */
  DB_LIST_TABLES: 'db:list-tables',
  /** 列出表的字段（名称 / 类型 / 注释） */
  DB_LIST_FIELDS: 'db:list-fields',
  /** 获取表注释（标签栏展示用） */
  DB_GET_TABLE_COMMENT: 'db:get-table-comment',
  /** 获取表 DDL（建表语句） */
  DB_GET_DDL: 'db:get-ddl',
  /** 建立数据库连接（连接常驻主进程，按 id 管理） */
  DB_CONNECT: 'db:connect',
  /** 查询连接是否已建立（切换表标签时避免重复自动连接） */
  DB_IS_CONNECTED: 'db:is-connected',
  /** 断开数据库连接 */
  DB_DISCONNECT: 'db:disconnect',
  /** 新建数据库（MySQL/PG 建库、MongoDB 建集合隐式建库、ES 建索引） */
  DB_CREATE_DATABASE: 'db:create-database',
  /** MongoDB 文档写操作（insert / update / delete） */
  DB_MONGO_WRITE: 'db:mongo-write',
  /** Elasticsearch 文档写操作（index / update / delete） */
  DB_ES_WRITE: 'db:es-write',
  /** 在已连接的数据库上执行 SQL */
  DB_QUERY: 'db:query',
  /** 加密敏感字符串（连接密码，safeStorage） */
  DB_ENCRYPT_SECRET: 'db:encrypt-secret',
  /** 解密敏感字符串 */
  DB_DECRYPT_SECRET: 'db:decrypt-secret',
  /** 测试 SSH 连接 */
  SSH_TEST: 'ssh:test',
  /** 建立 SSH 连接（连接常驻主进程，按 id 管理） */
  SSH_CONNECT: 'ssh:connect',
  /** 查询 SSH 连接是否已建立 */
  SSH_IS_CONNECTED: 'ssh:is-connected',
  /** 断开 SSH 连接 */
  SSH_DISCONNECT: 'ssh:disconnect',
  /** 启动 SSH 交互 shell 会话 */
  SSH_SHELL_START: 'ssh:shell-start',
  /** 写入 shell 输入（stdin） */
  SSH_SHELL_INPUT: 'ssh:shell-input',
  /** 调整 shell 终端尺寸（行列） */
  SSH_SHELL_RESIZE: 'ssh:shell-resize',
  /** 主进程 → 渲染进程：SSH 会话事件（输出/状态/错误） */
  SSH_EVENT: 'ssh:event',
  /** SFTP：列出远程目录 */
  SFTP_LIST: 'sftp:list',
  /** SFTP：上传本地文件到远程（主进程弹选择框） */
  SFTP_UPLOAD: 'sftp:upload',
  /** SFTP：下载远程文件到本地（主进程弹保存框） */
  SFTP_DOWNLOAD: 'sftp:download',
  /** SFTP：删除远程文件/目录 */
  SFTP_DELETE: 'sftp:delete',
  /** SFTP：新建远程目录 */
  SFTP_MKDIR: 'sftp:mkdir'
} as const;

/** 应用信息：运行时信息 + 应用版本 */
export interface AppInfo extends RuntimeInfo {
  version: string;
}

/** 更新日志读取结果 */
export interface AppChangelogResult {
  ok: boolean;
  content: string;
  error?: string;
}
