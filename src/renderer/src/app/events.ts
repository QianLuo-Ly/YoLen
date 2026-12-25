/**
 * 职责：跨模块事件常量、事件载荷与共享 UI 契约的单一来源（app 壳与业务模块共用）。
 * 约束：此文件不得 import features/ 下任何模块，否则共享层反向依赖业务层并形成循环。
 * 限制：事件名一经派发即成跨模块协议，重命名需同时改所有派发方与订阅方。
 */

import type { ReactNode } from 'react';

/** 侧栏树重载事件：模块在数据变更后触发（如选定数据库后刷新并展开该节点） */
export const SIDEBAR_RELOAD_EVENT = 'yolen:sidebar-reload';

/** 叶子内容打开事件：模块双击叶子节点（如表）后触发，通知内容区渲染真实视图 */
export const LEAF_OPEN_EVENT = 'yolen:leaf-open';

/** 表注释拉取完成事件：内容区连接就绪后拉取表注释，通知顶部标签栏展示（detail: { tabId, comment }） */
export const TABLE_COMMENT_EVENT = 'yolen:table-comment';

/** 跨模块联动：打开 API 模块并选中指定请求（detail: 请求 id） */
export const OPEN_API_REQUEST_EVENT = 'yolen:open-api-request';

/** 跨模块联动：终端日志「复现为 API 请求」（detail: ReproduceApiPayload） */
export const REPRODUCE_API_EVENT = 'yolen:reproduce-api';

/** 复现 API 请求的载荷（终端日志行解析得到） */
export interface ReproduceApiPayload {
  method: string;
  url: string;
  name?: string;
}

/** 跨模块联动：终端日志「用该值查库」→ 数据库模块打开预填 SQL 的控制台（detail: QueryDbFromLogPayload） */
export const QUERY_DB_FROM_LOG_EVENT = 'yolen:query-db-from-log';

/** 终端日志「用该值查库」的载荷（由终端模块派发，数据库模块消费并构造起步 SQL） */
export interface QueryDbFromLogPayload {
  /** 从日志行提取的定位值 */
  value: string;
  /** 日志行原文（放进 SQL 注释，便于回溯这条查询的来处） */
  source?: string;
  /** 日志所在 SSH 连接的主机名：用于优先选中指向同一台机器的数据库连接 */
  sshHost?: string;
}

/** 打开 SQL 控制台：在数据库模块新建一个控制台标签（detail: { connId, database?, schema?, initialSql? }） */
export const OPEN_SQL_CONSOLE_EVENT = 'yolen:open-sql-console';

/** 打开 SQL 控制台的载荷：connectionId 为连接 id；database/schema 为右键绑定的库/schema（可缺省） */
export interface OpenSqlConsolePayload {
  connId: string;
  database?: string;
  schema?: string;
  /** 新建时预填进控制台编辑器的 SQL（仅在建标签那一刻 seed 一次，之后用户可自由编辑） */
  initialSql?: string;
}

/** 连接被删除事件：App 据此清理指向已删连接的表标签（detail: 连接 id） */
export const CONNECTION_DELETED_EVENT = 'yolen:connection-deleted';

/** 内容区背景图变更事件：设置页上传/移除后通知 App 刷新背景层 */
export const BG_CHANGED_EVENT = 'yolen:bg-changed';

/**
 * 跨模块联动：打开设置模块的指定条目（detail: 设置项 id，如 's-proxy'）。
 * 用途：驱动管理里「无法连接 npm 源」时一键跳到代理配置，不用用户自己在侧栏找。
 */
export const OPEN_SETTINGS_ITEM_EVENT = 'yolen:open-settings-item';

/** 侧栏右键菜单项 */
export interface ContextMenuItem {
  label: string;
  /** 菜单项前装饰图标（ReactNode，如数据库品牌 logo） */
  icon?: ReactNode;
  /** 危险操作（删除等）用红色标示 */
  danger?: boolean;
  /** 禁用（如驱动已安装时「下载驱动」不可点），禁用项点击不触发 */
  disabled?: boolean;
  /** 'dialog'：点击后由 Sidebar 渲染 renderContextDialog；否则直接执行 onSelect */
  kind?: 'dialog';
  /** 同一模块多个 dialog 菜单项时用于区分（如「编辑连接」vs「新建数据库」） */
  dialogKey?: string;
  /** 危险操作确认弹窗：由 Sidebar 统一弹出 ConfirmActionModal，确认后才执行 onSelect */
  confirm?: { title: string; message: ReactNode };
  onSelect?: () => void;
}
