import type {
  ApiAuthType,
  ApiBodyType,
  ApiRequestData,
  HttpMethod,
  KeyValuePair
} from '@shared/types';

/**
 * HTTP 请求发送前的参数校验（纯函数，无 electron 依赖，可单测）。
 * 与 sshValidate.ts / db/validate.ts / mq/validate.ts 同模式：handler 内按 AGENTS.md §5.2
 * 五项校验（类型 / 长度上限 / 数值范围 / 白名单 / 结构），约定返回错误信息字符串，合法返回 null。
 *
 * 背景：API_SEND_REQUEST 是渲染层唯一能驱动主进程发起任意出网请求的通道，
 * 此前 url / params / headers / body 全无类型与长度约束（同目录 websocket / sse / db / mq 均有），
 * 被攻陷的渲染层可一次 invoke 灌入超大 body 或海量请求头，主进程整体缓冲后内存压力陡增。
 */

/** 请求 URL 长度上限（与 sse.ts / websocket.ts 的 URL 上限保持一致） */
export const MAX_URL_LEN = 8192;
/** 请求头 / 查询参数条数上限（防被攻陷的渲染层灌入超长数组） */
export const MAX_PAIRS = 200;
/** 键值对单项 key 长度上限（HTTP 头名实际远小于此值） */
export const MAX_PAIR_KEY_LEN = 1024;
/** 键值对单项 value 长度上限（容纳长 JWT / Cookie，同时封住无界增长） */
export const MAX_PAIR_VALUE_LEN = 64 * 1024;
/** 请求体长度上限（字符数，与 api.ts 的响应体 MAX_BODY_BYTES 同量级；独立声明避免依赖 electron 模块） */
export const MAX_REQUEST_BODY_LEN = 10 * 1024 * 1024;

/** 方法 / 请求体类型 / 认证方式白名单（§5.2 #4：枚举参数必须白名单校验）
 *  `satisfies` 保证与 shared/types 的联合类型保持同步：新增枚举值而漏在此登记时编译报错 */
const METHOD_SET = new Set<string>([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
  'OPTIONS'
] satisfies HttpMethod[]);
const BODY_TYPE_SET = new Set<string>(['none', 'json', 'text', 'form'] satisfies ApiBodyType[]);
const AUTH_TYPE_SET = new Set<string>([
  'none',
  'basic',
  'bearer',
  'apikey'
] satisfies ApiAuthType[]);

/** 键值对数组形状校验：数组 + 条数上限 + 每项 key/value 为有限长度字符串 */
function checkPairs(value: unknown, field: string): string | null {
  if (!Array.isArray(value)) return `${field}必须是数组`;
  if (value.length > MAX_PAIRS) return `${field}数量不能超过 ${MAX_PAIRS} 条`;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return `${field}项格式不合法`;
    const { key, value: v } = item as Partial<KeyValuePair>;
    if (typeof key !== 'string' || key.length > MAX_PAIR_KEY_LEN) return `${field}的键不合法`;
    if (typeof v !== 'string' || v.length > MAX_PAIR_VALUE_LEN) return `${field}的值不合法`;
  }
  return null;
}

/**
 * 校验一次待发送的 API 请求。
 * 返回 null 表示通过，否则返回可直接展示给用户的失败原因。
 */
export function checkApiRequest(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '请求数据不合法';
  const req = data as Partial<ApiRequestData>;
  if (typeof req.url !== 'string' || !req.url.trim()) return '请求地址不能为空';
  if (req.url.length > MAX_URL_LEN) return `请求地址过长（上限 ${MAX_URL_LEN} 字符）`;
  if (typeof req.method !== 'string' || !METHOD_SET.has(req.method)) {
    return `不支持的请求方法：${String(req.method)}`;
  }
  const paramsError = checkPairs(req.params, '查询参数');
  if (paramsError) return paramsError;
  const headersError = checkPairs(req.headers, '请求头');
  if (headersError) return headersError;
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '请求体格式不合法';
  if (typeof body.type !== 'string' || !BODY_TYPE_SET.has(body.type)) {
    return `不支持的请求体类型：${String(body.type)}`;
  }
  if (typeof body.content !== 'string') return '请求体内容不合法';
  if (body.content.length > MAX_REQUEST_BODY_LEN) {
    return `请求体过大（上限 ${MAX_REQUEST_BODY_LEN / 1024 / 1024}MB）`;
  }
  if (req.auth !== undefined && req.auth !== null) {
    if (typeof req.auth !== 'object' || Array.isArray(req.auth)) return '认证配置不合法';
    if (typeof req.auth.type !== 'string' || !AUTH_TYPE_SET.has(req.auth.type)) {
      return '认证配置不合法';
    }
  }
  return null;
}
