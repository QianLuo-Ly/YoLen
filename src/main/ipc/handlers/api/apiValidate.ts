import type { ApiAuthType, ApiBodyType, ApiRequestData, HttpMethod } from '@shared/types';
import { checkStringPairs, isPlainObject } from '../../validateCommon';

/**
 * 职责：HTTP 请求发送前的参数校验（纯函数，无 electron 依赖，可单测）。
 * 约束：五项校验（类型 / 长度上限 / 数值范围 / 白名单 / 结构），与 ssh / db / mq 的
 *       validate.ts 同模式；返回错误信息字符串，合法返回 null。
 *       API_SEND_REQUEST 是渲染层唯一能驱动主进程发起任意出网请求的通道，必须设上限——
 *       被攻陷的渲染层可一次 invoke 灌入超大 body 或海量请求头。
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

/** 方法 / 请求体类型 / 认证方式白名单（枚举参数必须白名单校验）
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

/** 认证子对象字段长度上限（与请求头 / 查询参数的键值上限一致） */
const AUTH_FIELD_MAX = MAX_PAIR_VALUE_LEN;
const AUTH_KEY_MAX = MAX_PAIR_KEY_LEN;
/** apikey.addTo 白名单（单一事实源，与 shared/types 的 ApiAuth 对齐） */
const APIKEY_ADD_TO_SET = new Set(['header', 'query']);

/** 键值对数组形状校验：复用公共原语，保持模块内既有上限常量 */
function checkPairs(value: unknown, field: string): string | null {
  return checkStringPairs(value, field, {
    maxCount: MAX_PAIRS,
    maxKeyLen: MAX_PAIR_KEY_LEN,
    maxValueLen: MAX_PAIR_VALUE_LEN
  });
}

/** 拒绝会破坏请求头 / 查询串的控制字符（CRLF 注入） */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 认证子字段校验：类型 / 长度 / 结构 / addTo 白名单。
 * 只按 auth.type 对应的子对象校验，避免显式认证注入未校验的头名或超长 token。
 * @param auth 待校验认证配置（可为 undefined / null）
 * @returns 错误信息字符串，合法返回 null
 */
export function checkAuthConfig(auth: unknown): string | null {
  if (auth === undefined || auth === null) return null;
  if (!isPlainObject(auth)) return '认证配置不合法';
  if (typeof auth['type'] !== 'string' || !AUTH_TYPE_SET.has(auth['type'])) return '认证配置不合法';
  const type = auth['type'] as ApiAuthType;
  if (type === 'none') return null;
  const expectedKey = type === 'basic' ? 'basic' : type === 'bearer' ? 'bearer' : 'apikey';
  const sub = auth[expectedKey];
  if (!isPlainObject(sub)) return '认证配置不合法';
  switch (type) {
    case 'basic': {
      const { username, password } = sub as { username?: unknown; password?: unknown };
      if (
        typeof username !== 'string' ||
        username.length > AUTH_FIELD_MAX ||
        typeof password !== 'string' ||
        password.length > AUTH_FIELD_MAX ||
        hasControlChars(username)
      ) {
        return 'Basic 认证配置不合法';
      }
      return null;
    }
    case 'bearer': {
      const { token } = sub as { token?: unknown };
      if (typeof token !== 'string' || token.length > AUTH_FIELD_MAX || hasControlChars(token)) {
        return 'Bearer 认证配置不合法';
      }
      return null;
    }
    case 'apikey': {
      const { key, value, addTo } = sub as {
        key?: unknown;
        value?: unknown;
        addTo?: unknown;
      };
      if (
        typeof key !== 'string' ||
        !key.trim() ||
        key.length > AUTH_KEY_MAX ||
        hasControlChars(key) ||
        typeof value !== 'string' ||
        value.length > AUTH_FIELD_MAX
      ) {
        return 'API Key 认证配置不合法';
      }
      if (!APIKEY_ADD_TO_SET.has(addTo as string)) return 'API Key 注入位置不合法';
      return null;
    }
    default:
      return null;
  }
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
  return checkAuthConfig(req.auth);
}
