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

/** 一次可发送的 API 请求 */
export interface ApiRequestData {
  method: HttpMethod;
  url: string;
  params: KeyValuePair[];
  headers: KeyValuePair[];
  body: ApiRequestBody;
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

/** API 条目类型：HTTP 请求 / WebSocket 连接 */
export type ApiItemKind = 'http' | 'websocket';

/** WebSocket 连接状态 */
export type WebSocketStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

/** WebSocket 消息（发送或接收） */
export interface WebSocketMessage {
  direction: 'send' | 'receive';
  data: string;
  time: number;
}

/** 主进程推送的 WebSocket 事件 */
export interface WebSocketEvent {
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
  /** 最近一次发送时间戳（用于请求历史排序） */
  lastSentAt?: number;
  /** 是否收藏（置顶显示） */
  favorite?: boolean;
}
