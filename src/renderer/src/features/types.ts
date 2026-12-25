import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { DbKind, ModuleDefinition, ModuleItem } from '@shared/types';
import type { ContextMenuItem } from '../app/events';

// 跨模块事件常量与共享 UI 契约的单一来源在 app/events.ts；此处 re-export 保持既有 import 路径兼容
export {
  SIDEBAR_RELOAD_EVENT,
  LEAF_OPEN_EVENT,
  TABLE_COMMENT_EVENT,
  OPEN_API_REQUEST_EVENT,
  REPRODUCE_API_EVENT,
  QUERY_DB_FROM_LOG_EVENT,
  OPEN_SQL_CONSOLE_EVENT,
  CONNECTION_DELETED_EVENT,
  BG_CHANGED_EVENT,
  OPEN_SETTINGS_ITEM_EVENT
} from '../app/events';
export type {
  ContextMenuItem,
  ReproduceApiPayload,
  QueryDbFromLogPayload,
  OpenSqlConsolePayload
} from '../app/events';

/** 已打开的表标签（双击表后保留在顶部标签栏，可切换回看） */
export interface TableTab {
  id: string;
  connId: string;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空字符串） */
  schema: string;
  table: string;
  /** 标签栏显示的标题（表名） */
  label: string;
  /** 表注释（异步拉取，可能为空） */
  comment?: string;
  /** 连接类型（MySQL / PostgreSQL），用于标签栏与标题行显示品牌图标区分 */
  kind?: DbKind;
  /** 标签类型：'table'（数据表，默认）| 'console'（SQL 控制台，无表名） */
  type?: 'table' | 'console';
  /** 控制台预填 SQL（仅在该标签创建时 seed 编辑器一次；表标签不适用） */
  initialSql?: string;
}

/**
 * 节点 id 段编码：名称可能含 |（Redis key、PG 表名等），与 id 分隔符冲突会被 split 截断导致
 * 打开/删除操作错对象。生成 id 时编码、解析时解码（encodeURIComponent 同时处理 % 与 |）。
 */
export function encodeIdPart(part: string): string {
  return encodeURIComponent(part);
}

/** 节点 id 段解码（容错：旧缓存未编码的 id 原样返回；非法 % 序列不抛错） */
export function decodeIdPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * 从表节点 id 解析标签。格式：
 * - MySQL：table|connId|database||table（schema 段为空）
 * - PostgreSQL：table|connId|database|schema|table
 * 各名称段在生成时经 encodeIdPart 编码，此处还原为原始名称。
 */
export function parseTableTab(id: string): Omit<TableTab, 'id' | 'label'> | null {
  const [, connId, database, schema = '', table] = id.split('|');
  if (!connId || !database || !table) return null;
  return {
    connId,
    database: decodeIdPart(database),
    schema: decodeIdPart(schema),
    table: decodeIdPart(table)
  };
}

/**
 * 渲染进程使用的模块元数据：在共享的 ModuleDefinition 之上扩展 UI 信息。
 * 业务数据（key/label/items）与 UI（icon）分离：共享层不依赖 React，
 * UI 增强只存在于渲染进程。
 */
export interface ModuleMeta extends ModuleDefinition {
  icon: ReactElement;
  /**
   * 可选：模块自定义条目内容渲染器。
   * 返回 ReactNode 时右侧大窗口渲染该内容（如设置面板、API 请求编辑器）；
   * 返回 null 时回退到默认占位视图。
   */
  renderItem?: (item: ModuleItem) => ReactNode;
  /**
   * 可选：动态条目源（如用户保存的请求 / 数据库连接）。
   * 返回 null 或未定义时回退到静态 items。
   */
  getDynamicItems?: () => ModuleItem[] | null;
  /**
   * 可选：条目变更订阅（新增 / 保存 / 删除后通知侧栏刷新）。
   * 返回取消订阅函数。
   */
  subscribeItems?: (listener: () => void) => () => void;
  /**
   * 可选：「+」新建按钮行为。返回新条目的 id（App 会自动选中）；
   * 返回 null 表示仅清空选中。
   */
  onNew?: () => string | null;
  /**
   * 可选：新建对话框组件（优先于 onNew 使用）。
   * 打开时渲染弹窗，onClose(id) 传入新条目 id 供 App 选中。
   */
  NewDialog?: ComponentType<{ onClose: (id?: string) => void }>;
  /**
   * 可选：侧栏头部新建按钮的文字（缺省「新建{label}」）。
   * 连接类模块统一用「新建连接」，API 调试用「新建请求」。
   */
  newLabel?: string;
  /**
   * 可选：侧栏头部下方的自定义区块（如数据库模块的驱动安装状态）。
   */
  renderSidebarExtra?: () => ReactNode;
  /**
   * 可选：异步加载树形子节点（展开箭头触发）。
   * 返回 null 表示该节点无子节点（叶子）。
   */
  loadChildren?: (item: ModuleItem) => Promise<ModuleItem[] | null>;
  /**
   * 可选：渲染不在顶层 items 中的选中条目（如树形叶子节点）。
   * 返回 null 时回退到默认空状态。
   */
  renderSelected?: (id: string) => ReactNode;
  /**
   * 可选：侧栏条目行内右侧的操作按钮（如数据库连接上的「选择数据库」）。
   * 返回 ReactNode 渲染在条目文字右侧；不定义则不渲染。
   */
  renderItemAction?: (item: ModuleItem) => ReactNode;
  /**
   * 可选：条目双击行为（如双击数据库连接/库节点 → 自动连接并展开加载）。
   * 由模块自行处理（可 dispatch SIDEBAR_RELOAD_EVENT 让侧栏展开重载）。
   */
  onDoubleClick?: (item: ModuleItem) => void;
  /**
   * 可选：条目图标（渲染在条目左侧，替代默认状态点）。
   * 如数据库连接条目显示数据库 logo。
   */
  renderItemIcon?: (item: ModuleItem) => ReactNode;
  /**
   * 可选：条目右键菜单项。返回 null/空数组则不显示菜单。
   * kind='dialog' 的项点击后渲染 renderContextDialog。
   */
  contextMenuItems?: (item: ModuleItem) => ContextMenuItem[] | null;
  /**
   * 可选：右键菜单 'dialog' 项对应的弹窗渲染（如编辑连接弹窗）。
   * dialogKey 为菜单项的 dialogKey（未设置时为 undefined），用于区分多个弹窗。
   */
  renderContextDialog?: (item: ModuleItem, onClose: () => void, dialogKey?: string) => ReactNode;
  /**
   * 可选：侧栏头部「+」按钮旁的自定义操作按钮（如数据库模块的「重新连接」）。
   * selectedId 为当前选中条目的 id（未选中时为 null），由模块自行判断是否可用。
   */
  renderHeaderAction?: (selectedId: string | null) => ReactNode;
  /**
   * 可选：侧栏树默认展开的节点 id（进入该模块时计算一次并展开）。
   * 返回 null/空数组则全部收起。
   */
  defaultExpandedIds?: () => string[];
  /**
   * 可选：进入模块时默认选中的条目 id。
   * 用于树形侧栏——顶层第一个节点可能是分组容器（selectable:false），不能直接当选中项，
   * 需由模块给出「第一个真正可打开的条目」。不定义时回退为 getDynamicItems()[0]。
   */
  firstSelectableId?: () => string | null;
}
