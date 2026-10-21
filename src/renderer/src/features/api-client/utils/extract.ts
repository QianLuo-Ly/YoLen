import type { ApiExtractRule, ApiResponseResult, EnvVar } from '@shared/types';
import { getByPath } from './tests';

/**
 * 声明式响应变量提取（与后置脚本互补的可视化方式）。
 *
 * 每条规则从响应中取一个值写入环境变量，后续请求可用 `{{变量名}}` 引用。
 * 取值逻辑为纯函数（resolveExtractValues），与断言共用 tests.ts 的 getByPath（点号路径，支持数组下标），
 * 避免重复实现路径解析。写回环境变量的动作由调用方通过 store.saveEnvVars 完成（保持本模块无副作用）。
 */

/** 一条提取结果（变量名 + 值） */
export interface ExtractOutcome {
  key: string;
  value: string;
}

/** 把提取到的值转成字符串（字符串原样；对象/数字 JSON 化） */
function stringifyExtracted(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'object') {
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return String(raw);
}

/** 大小写不敏感地读取响应头（Headers 记录键名大小写不定） */
function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.trim().toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

/**
 * 执行启用的提取规则，返回命中（取值存在）的变量列表。
 * - body：解析 bodyText 为 JSON 后按点号路径取值（JSON 解析失败或无 body 时该规则跳过）
 * - header：按头名大小写不敏感取值
 * 未命中的规则（路径不存在 / 头不存在）跳过，不会用空值覆盖已有变量。
 */
export function resolveExtractValues(
  rules: ApiExtractRule[] | undefined,
  response: ApiResponseResult
): ExtractOutcome[] {
  if (!rules || rules.length === 0) return [];
  const enabled = rules.filter(
    (r) => r.enabled && r.variable.trim() !== '' && r.path.trim() !== ''
  );
  if (enabled.length === 0) return [];

  // 响应体 JSON 只在确需时解析一次
  let json: unknown;
  let jsonParsed = false;
  const getJson = (): unknown => {
    if (!jsonParsed) {
      jsonParsed = true;
      try {
        json = JSON.parse(response.bodyText);
      } catch {
        json = undefined;
      }
    }
    return json;
  };

  const out: ExtractOutcome[] = [];
  for (const rule of enabled) {
    if (rule.source === 'header') {
      const value = readHeader(response.headers, rule.path);
      if (value !== undefined) out.push({ key: rule.variable.trim(), value });
      continue;
    }
    // source === 'body'
    const raw = getByPath(getJson(), rule.path.trim());
    if (raw !== undefined && raw !== null) {
      out.push({ key: rule.variable.trim(), value: stringifyExtracted(raw) });
    }
  }
  return out;
}

/**
 * 把提取结果合并进现有变量集合：同名覆盖，新名追加（保持原顺序，新变量排在末尾）。
 * 返回新数组（不修改入参）。
 */
export function mergeEnvVars(current: EnvVar[], updates: ExtractOutcome[]): EnvVar[] {
  if (updates.length === 0) return current;
  const next = current.map((v) => ({ ...v }));
  for (const u of updates) {
    const existing = next.find((v) => v.key === u.key);
    if (existing) existing.value = u.value;
    else next.push({ key: u.key, value: u.value });
  }
  return next;
}
