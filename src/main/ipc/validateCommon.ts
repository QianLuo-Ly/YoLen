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

/** 标识符类上限（连接名 / 库名 / 表名 / 目的地名，对齐 §5.2 模板 253） */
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
