/** HTTP 请求方法 */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';

/** 请求头 / 查询参数中的键值对 */
export interface KeyValuePair {
  key: string;
  value: string;
  enabled: boolean;
}

/** 请求体类型 */
export type ApiBodyType = 'none' | 'json' | 'text' | 'form';

/** 请求体内容 */
export interface ApiRequestBody {
  type: ApiBodyType;
  content: string;
}

/** 认证方式类型 */
export type ApiAuthType = 'none' | 'basic' | 'bearer' | 'apikey';

/** 认证配置（发送时由主进程注入 Authorization 头或查询参数） */
export interface ApiAuth {
  type: ApiAuthType;
  /** Basic：用户名 + 密码 → Authorization: Basic base64(u:p) */
  basic?: { username: string; password: string };
  /** Bearer Token → Authorization: Bearer <token> */
  bearer?: { token: string };
  /** API Key：可放请求头或查询参数 */
  apikey?: { key: string; value: string; addTo: 'header' | 'query' };
}

/** 断言类型 */
export type ApiAssertionType =
  'status' | 'jsonPathExists' | 'jsonPathEquals' | 'bodyContains' | 'bodyMatches';

/** 一条断言配置 */
export interface ApiAssertion {
  id: string;
  type: ApiAssertionType;
  /**
   * 断言目标：
   * - status：期望状态码（如 200）
   * - jsonPathExists / jsonPathEquals：JSON 路径（如 data.user.id，支持点号）
   * - bodyContains：期望包含的文本
   * - bodyMatches：期望匹配的正则
   */
  target: string;
  /** jsonPathEquals 的期望值（字符串形式比较） */
  expected?: string;
  enabled: boolean;
}

/** 单条断言执行结果 */
export interface ApiAssertionResult {
  assertion: ApiAssertion;
  passed: boolean;
  /** 实际值（供结果展示；断言未执行时为空） */
  actual: string;
  /** 断言执行出错信息（如 JSON 解析失败） */
  error?: string;
}

/** 一次可发送的 API 请求 */
export interface ApiRequestData {
  method: HttpMethod;
  url: string;
  params: KeyValuePair[];
  headers: KeyValuePair[];
  body: ApiRequestBody;
  /** 认证配置（未配置或 none 时不注入） */
  auth?: ApiAuth;
}

/** 请求发送结果（来自主进程，无 CORS 限制） */
export interface ApiResponseResult {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyText: string;
  sizeBytes: number;
  durationMs: number;
  /** ok 为 false 时的错误信息（网络错误 / 超时 / 大小超限等） */
  error?: string;
}

/** 请求导出结果（保存对话框）；strippedCredentials 标记导出时是否已将认证凭据脱敏 */
export type ApiFileResult =
  | { ok: true; path: string; strippedCredentials?: boolean }
  | { ok: false; error?: string };

/** 请求导入结果（打开对话框 + 解析） */
export type ApiImportResult = { ok: true; data: ApiRequestItem } | { ok: false; error?: string };

/** API 条目类型：HTTP / WebSocket / SSE / GraphQL / Socket.IO */
export type ApiItemKind = 'http' | 'websocket' | 'sse' | 'graphql' | 'socketio';

/** SSE 连接状态 */
export type SseStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

/** SSE 收到的消息（event 类型 + 数据） */
export interface SseMessage {
  event: string;
  data: string;
  time: number;
  /** 渲染层自增序号（仅作稳定列表 key 用） */
  seq?: number;
}

/** 主进程推送的 SSE 事件（connectionId 用于多面板区分） */
export interface SseEvent {
  connectionId: string;
  status: SseStatus;
  /** status 为 open 时收到的消息 */
  message?: SseMessage;
  /** status 为 error 时的错误信息 */
  error?: string;
}

/** Socket.IO 连接状态 */
export type SocketIoStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

/** Socket.IO 消息（方向 + 事件名 + 数据） */
export interface SocketIoMessage {
  direction: 'send' | 'receive';
  event: string;
  data: string;
  time: number;
  /** 渲染层自增序号（仅作稳定列表 key 用） */
  seq?: number;
}

/** WebSocket 连接状态 */
export type WebSocketStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

/** WebSocket 消息（发送或接收） */
export interface WebSocketMessage {
  direction: 'send' | 'receive';
  data: string;
  time: number;
  /** 渲染层自增序号（仅作稳定列表 key 用） */
  seq?: number;
}

/** 主进程推送的 WebSocket 事件 */
export interface WebSocketEvent {
  /** 连接唯一标识（多面板各自独立连接，互不干扰） */
  connectionId: string;
  status: WebSocketStatus;
  message?: string;
  time: number;
}

/** 环境变量（请求中可用 {{key}} 引用） */
export interface EnvVar {
  key: string;
  value: string;
}

/**
 * 可保存的 API 请求条目（侧栏列表项 + 完整配置）。
 * http 条目使用 method/url/params/headers/body；
 * websocket 条目仅使用 url。
 */
export interface ApiRequestItem extends ApiRequestData {
  id: string;
  name: string;
  kind: ApiItemKind;
  /** 是否收藏（置顶显示） */
  favorite?: boolean;
  /** 所属集合 id（未设置 = 未分组） */
  collectionId?: string;
  /** 断言列表（发送后自动校验） */
  tests?: ApiAssertion[];
}
