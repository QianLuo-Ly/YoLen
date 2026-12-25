/**
 * IPC 参数校验的公共原语（db / mq 两个模块共用，纯函数可单测）。
 *
 * 为什么单独一层：`checkName` / `checkId` / `checkPort` / `checkOptionalString` 在
 * `handlers/db/validate.ts` 与 `handlers/mq/validate.ts` 里各写了一遍（逻辑逐字相同，
 * 只有长度上限常量不同）。校验规则一旦要改（比如标识符上限从 253 调到别的值），
 * 两份拷贝必然漂移，而漂移出来的是「一地放行、另一地拦截」这种最难查的问题。
 *
 * 约定与调用方一致：返回错误信息字符串，合法返回 null；handler 层据此返回 { ok:false, error }。
 */

/** 标识符类上限（连接名 / 库名 / 表名 / 目的地名，上限 253） */
export const IDENTIFIER_MAX = 253;
/** 连接 id 上限 */
export const ID_MAX = 253;

/** 名称类参数校验（非空 + 长度上限） */
export function checkName(value: unknown, field: string, max = IDENTIFIER_MAX): string | null {
  if (typeof value !== 'string') return `${field}类型不合法`;
  if (!value.trim()) return `${field}不能为空`;
  if (value.length > max) return `${field}超长（上限 ${max} 字符）`;
  return null;
}

/** 连接 id 校验 */
export function checkId(value: unknown): string | null {
  return checkName(value, '连接 id', ID_MAX);
}

/**
 * 端口校验（1-65535）。
 * allowZero：文件型数据库（SQLite）port 恒为 0，需显式放行。
 */
export function checkPort(value: unknown, allowZero = false): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '端口不合法';
  if (allowZero && value === 0) return null;
  if (value < 1 || value > 65535) return '端口超出范围（1-65535）';
  return null;
}

/** 可选字符串校验（undefined / null / 空串合法；上限由调用方按字段语义决定） */
export function optionalString(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  return checkName(value, field, max);
}

/** 可选数值校验（undefined / null 合法；否则须为有限数字且在 [min, max]） */
export function checkOptionalNumber(
  value: unknown,
  field: string,
  min: number,
  max: number
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${field}不合法`;
  if (value < min || value > max) return `${field}超出范围（${min}-${max}）`;
  return null;
}

/** 是否为普通对象（非 null / 非数组） */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 字符串键值对默认上限：对齐 HTTP 头 / 查询参数的条目、键长、值长与序列化体积上限 */
export interface StringPairLimits {
  maxCount?: number;
  maxKeyLen?: number;
  maxValueLen?: number;
  maxSerializedBytes?: number;
}

const DEFAULT_PAIR_LIMITS = {
  maxCount: 200,
  maxKeyLen: 1024,
  maxValueLen: 64 * 1024,
  maxSerializedBytes: 256 * 1024
};

function resolveLimits(limits?: StringPairLimits): Required<StringPairLimits> {
  return { ...DEFAULT_PAIR_LIMITS, ...limits };
}

function checkSerializedBytes(value: unknown, field: string, maxBytes: number): string | null {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return `${field}无法序列化`;
  }
  if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    return `${field}序列化后超过 ${Math.round(maxBytes / 1024)}KB 上限`;
  }
  return null;
}

/**
 * 校验字符串键值对数组（类型 / 条数 / 键长 / 值长 / 总序列化体积）。
 * @param value 待校验入参
 * @param field 字段名（用于错误文案）
 * @param limits 覆盖默认的条目数 / 键长 / 值长 / 序列化字节上限
 * @returns 错误信息字符串，合法返回 null
 */
export function checkStringPairs(
  value: unknown,
  field: string,
  limits?: StringPairLimits
): string | null {
  const cap = resolveLimits(limits);
  if (!Array.isArray(value)) return `${field}必须是数组`;
  if (value.length > cap.maxCount) return `${field}数量不能超过 ${cap.maxCount} 条`;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return `${field}项格式不合法`;
    const { key, value: v } = item as { key?: unknown; value?: unknown };
    if (typeof key !== 'string' || key.length > cap.maxKeyLen) return `${field}的键不合法`;
    if (typeof v !== 'string' || v.length > cap.maxValueLen) return `${field}的值不合法`;
  }
  if (cap.maxSerializedBytes < Infinity) {
    return checkSerializedBytes(value, field, cap.maxSerializedBytes);
  }
  return null;
}

/**
 * 校验字符串→字符串映射（头 / 队列参数等；额外限制序列化体积防海量键值对）。
 * @param value 待校验入参
 * @param field 字段名（用于错误文案）
 * @param limits 覆盖默认的条目数 / 键长 / 值长 / 序列化字节上限
 * @returns 错误信息字符串，合法（含 undefined / null）返回 null
 */
export function checkStringMap(
  value: unknown,
  field: string,
  limits?: StringPairLimits
): string | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return `${field}不合法`;
  const cap = resolveLimits(limits);
  const entries = Object.entries(value);
  if (entries.length > cap.maxCount) return `${field}数量不能超过 ${cap.maxCount} 条`;
  for (const [k, v] of entries) {
    if (k.length > cap.maxKeyLen) return `${field}的键不合法`;
    if (typeof v !== 'string') return `${field}的值不合法`;
    if (v.length > cap.maxValueLen) return `${field}的值超长`;
  }
  return checkSerializedBytes(value, field, cap.maxSerializedBytes);
}
