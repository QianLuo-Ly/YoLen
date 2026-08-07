import type { RuntimeInfo } from './runtime'

/** IPC 通道名：集中管理，渲染进程与主进程共用 */
export const IpcChannels = {
  /** 获取应用信息（版本 / 平台 / 运行时版本） */
  APP_GET_INFO: 'app:get-info',
  /** 获取更新日志（CHANGELOG.md 内容） */
  APP_GET_CHANGELOG: 'app:get-changelog',
  /** 发送 HTTP 请求（主进程执行，规避 CORS） */
  API_SEND_REQUEST: 'api:send-request',
  /** 建立 WebSocket 连接（主进程维护连接，规避浏览器限制） */
  WS_CONNECT: 'ws:connect',
  /** 通过已建立的 WebSocket 发送消息 */
  WS_SEND: 'ws:send',
  /** 关闭 WebSocket 连接 */
  WS_CLOSE: 'ws:close',
  /** 主进程 → 渲染进程：WebSocket 状态/消息事件推送 */
  WS_EVENT: 'ws:event',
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
  /** 获取表 DDL（建表语句） */
  DB_GET_DDL: 'db:get-ddl',
  /** 建立数据库连接（连接常驻主进程，按 id 管理） */
  DB_CONNECT: 'db:connect',
  /** 断开数据库连接 */
  DB_DISCONNECT: 'db:disconnect',
  /** 在已连接的数据库上执行 SQL */
  DB_QUERY: 'db:query',
  /** 加密敏感字符串（连接密码，safeStorage） */
  DB_ENCRYPT_SECRET: 'db:encrypt-secret',
  /** 解密敏感字符串 */
  DB_DECRYPT_SECRET: 'db:decrypt-secret'
} as const

/** 应用信息：运行时信息 + 应用版本 */
export interface AppInfo extends RuntimeInfo {
  version: string
}

/** 更新日志读取结果 */
export interface AppChangelogResult {
  ok: boolean
  content: string
  error?: string
}
