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
  { ok: true; path: string; strippedCredentials?: boolean } | { ok: false; error?: string };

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
  /** 前置脚本（发送前执行；可读取/写入变量，可改写请求） */
  preScript?: string;
  /** 后置脚本（收到响应后执行；可提取字段写入变量） */
  postScript?: string;
  /** 响应字段提取规则（声明式提取，可视化编辑；与后置脚本互补） */
  extract?: ApiExtractRule[];
}

/** 响应字段提取规则：把响应中的某个值写入变量，供后续请求以 {{变量名}} 引用 */
export interface ApiExtractRule {
  id: string;
  /** 取值来源 */
  source: 'body' | 'header';
  /** 取值路径：body 用点号路径（如 data.token），header 用头名 */
  path: string;
  /** 写入的变量名 */
  variable: string;
  enabled: boolean;
}

/** 脚本执行阶段：pre=请求前；post=响应后 */
export type ApiScriptPhase = 'pre' | 'post';

/** 脚本执行输入（脚本在主进程 node:vm 沙箱执行，渲染层只传数据） */
export interface ApiScriptInput {
  phase: ApiScriptPhase;
  /** 脚本源码 */
  code: string;
  /** 当前可用变量（脚本可增删改） */
  variables: EnvVar[];
  /** 请求快照（仅 pre 阶段提供；脚本可通过 pm.request 改写） */
  request?: ApiRequestData;
  /** 响应快照（仅 post 阶段提供，只读） */
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    bodyText: string;
  };
}

/** 脚本执行结果 */
export interface ApiScriptResult {
  ok: boolean;
  /** 执行后的变量集合（含脚本新增/修改的） */
  variables: EnvVar[];
  /** 前置脚本改写后的请求（仅 pre 阶段，且脚本确有改动时返回） */
  request?: ApiRequestData;
  /** console 输出（便于在 UI 里调试脚本） */
  logs: string[];
  error?: string;
}

/** Cookie jar 条目（主进程按域名维护，发送时自动回填） */
export interface ApiCookie {
  domain: string;
  path: string;
  name: string;
  /** 值（渲染层展示时脱敏，不回显明文） */
  value: string;
  /** 仅 HTTPS 发送 */
  secure?: boolean;
  /** 禁止脚本读取（仅作标记，主进程行为一致） */
  httpOnly?: boolean;
  /** 过期时间（ms；未设置 = 会话 Cookie，应用退出即失效） */
  expires?: number;
}
