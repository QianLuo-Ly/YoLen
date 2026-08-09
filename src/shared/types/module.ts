/** 业务模块标识：与左侧 ActivityBar 的工具一一对应 */
export type ModuleKey = 'terminal' | 'database' | 'api' | 'mq' | 'k8s' | 'settings';

/** 连接 / 会话的状态（仅连接类模块使用） */
export type ItemStatus = 'online' | 'offline';

/** 侧栏列表中的一个条目：连接、会话或设置项 */
export interface ModuleItem {
  id: string;
  /** 显示名：连接名 / 会话名 / 设置项名称 */
  name: string;
  /** 次级信息：host:port / 环境说明 */
  subtitle?: string;
  /** 彩色徽标（如 HTTP 方法 GET/POST），渲染层按值着色（无 React 依赖） */
  badge?: string;
  /** 连接状态（设置类条目无此字段） */
  status?: ItemStatus;
  /** 详情区说明文字 */
  description: string;
  /** 可选：树形子节点（如数据库的表）；展开时可由模块异步加载 */
  children?: ModuleItem[];
  /** 可选：显式声明不可展开（如数据表暂不支持下钻时隐藏展开箭头） */
  expandable?: boolean;
  /** 可选：单击是否选中（数据表等叶子单击无查看内容，设为 false 时单击不改变右侧） */
  selectable?: boolean;
}

/**
 * 模块定义（纯数据，无 UI 依赖，可被主/渲染进程共用）。
 * 渲染进程的 ModuleMeta 在其基础上扩展 icon 等 UI 信息。
 */
export interface ModuleDefinition {
  key: ModuleKey;
  label: string;
  description: string;
  /** 侧栏条目列表；空数组表示「暂无」，UI 显示空状态 */
  items: ModuleItem[];
}
