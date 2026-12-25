/**
 * 职责：配置迁移的文件层校验（纯函数，无 electron 依赖，可单测）。
 * 约束：
 * 1. **外框校验**——导出包来自渲染层，逐项校验类型 / 长度上限 / 条目数上限 /
 *    单条大小上限 / 结构，不因「自己家的渲染层」就不设上限；
 * 2. **明文凭据巡检**——导出文件会被拷进 U 盘、贴进群聊，含明文密码即真泄漏。
 *    只在导出前把疑似明文凭据的字段路径找出来提醒，不代替用户做加密决定。
 */

import type { ConfigExportBundle } from '@shared/types';

/** 导出条目数上限（配置规模应在几百条量级；上限只为防被攻陷渲染层灌入超大数据） */
export const MAX_EXPORT_ENTRIES = 2_000;
/** 单条目序列化后大小上限（与 store 单值上限一致） */
export const MAX_EXPORT_VALUE_BYTES = 5 * 1024 * 1024;
/** 条目键长度上限（键名进入 JSON；同时防超长键占用内存） */
export const MAX_EXPORT_KEY_LEN = 512;
/** 应用版本号长度上限 */
export const MAX_APP_VERSION_LEN = 64;
/** 导入文件大小上限：配置文件应为 KB 量级，1MB 已远超任何正常配置 */
export const MAX_IMPORT_FILE_BYTES = 1024 * 1024;

/** 凭据字段名识别（不区分大小写；覆盖驼峰 / 下划线两种常见写法） */
const SECRET_KEY_RE =
  /^(?:password|passwd|passphrase|private_?key|secret|client_?secret|credential|token|access_?token|refresh_?token|auth_?token|api_?key)$/i;
/** 已知明文凭据的完整路径（settings 代理密码不走 enc: 加密，属显式例外） */
const KNOWN_PLAINTEXT_KEYS = new Set(['proxy.password']);

/** 凭据键名判定：显式已知明文路径优先，其余按点号路径末段匹配字段名 */
function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (KNOWN_PLAINTEXT_KEYS.has(lower)) return true;
  const lastSegment = lower.split('.').pop() ?? '';
  return SECRET_KEY_RE.test(lastSegment);
}

/** 密文前缀：主进程 secret.ts 的加密产物形态 */
const CIPHER_PREFIX = 'enc:';

/**
 * 校验导出包外框。返回 null 表示合法，否则返回可读错误。
 * 逐条做大小检查而不是整体 `JSON.stringify` 后再量：整串序列化会在校验前
 * 就把可能超大的数据完整拼进内存，超限输入要先撑爆一次内存才被拒。
 */
export function validateExportBundle(bundle: unknown): string | null {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return '导出数据不合法';
  const b = bundle as Partial<ConfigExportBundle>;

  if (b.format !== 'yolen-config') return '导出数据缺少格式标识';
  if (b.version !== 1) return '不支持的导出版本';
  if (typeof b.exportedAt !== 'number' || !Number.isFinite(b.exportedAt)) return '导出时间不合法';
  if (typeof b.appVersion !== 'string' || b.appVersion.length > MAX_APP_VERSION_LEN) {
    return '应用版本号不合法';
  }
  if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) return '导出数据内容不合法';

  const keys = Object.keys(b.data);
  if (keys.length === 0) return '没有可导出的配置';
  if (keys.length > MAX_EXPORT_ENTRIES) {
    return `导出条目过多（上限 ${MAX_EXPORT_ENTRIES} 条）`;
  }
  for (const key of keys) {
    if (key.length > MAX_EXPORT_KEY_LEN) return '导出条目键名过长';
    let size: number;
    try {
      size = JSON.stringify((b.data as Record<string, unknown>)[key])?.length ?? 0;
    } catch {
      // 循环引用 / BigInt 等无法序列化的值：直接拒绝，不要拖到写盘时才抛
      return `配置项「${key}」无法序列化`;
    }
    if (size > MAX_EXPORT_VALUE_BYTES) return `配置项「${key}」超过单条大小上限`;
  }
  return null;
}

/**
 * 巡检疑似明文凭据，返回字段路径（如 `db.connections.0.password`）。
 *
 * 判定规则：字段名命中凭据名、值是**非空字符串**且不以 `enc:` 开头。
 * 为什么要巡检：凭据密文受 safeStorage 机器绑定保护，明文则是裸的——
 * 导出文件一旦外传，明文密码就是直接泄漏。这里只提示不阻断：
 * 名为 password 的字段也可能是模板引用（如 `{{dbPass}}`）或本就不敏感的占位值，
 * 一律拒绝会让功能不可用，因此把判断权交还用户，但必须让他知道。
 */
export function collectPlaintextSecretPaths(root: unknown, max = 20, maxDepth = 8): string[] {
  const found: string[] = [];

  const walk = (value: unknown, path: string, depth: number): void => {
    if (found.length >= max || depth > maxDepth) return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) walk(value[i], `${path}[${i}]`, depth + 1);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key;
      if (typeof child === 'string') {
        if (isSecretKey(key) && child !== '' && !child.startsWith(CIPHER_PREFIX)) {
          found.push(childPath);
        }
        continue;
      }
      walk(child, childPath, depth + 1);
    }
  };

  walk(root, '', 0);
  return found;
}

/** 导出文件名（纯函数便于单测）：yolen-config-20261008-1430.json */
export function exportFileName(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `yolen-config-${stamp}.json`;
}
