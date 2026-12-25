import type { ApiAssertion, ApiAssertionResult, ApiResponseResult } from '@shared/types';
import { messageOf } from '@shared/utils';

/** 断言正则长度上限（防超长正则对大 body 执行造成性能问题） */
const MAX_ASSERTION_REGEX_LENGTH = 200;
/** bodyMatches 可执行的响应体长度上限（与危险模式检测互为兜底，防大输入上的回溯冻结） */
export const MAX_ASSERTION_BODY_CHARS = 64 * 1024;

/** 量词起始字符（字符类外）；`?` 单独作量词时不放大回溯，故只判 + * { */
function isQuantifier(c: string): boolean {
  return c === '+' || c === '*' || c === '{';
}

/**
 * 找出「量词修饰的分组内部仍可重叠匹配」的结构：分组体含量词、分支或嵌套分组时，
 * 同一段文本有多条匹配路径（(.+)+、(a|aa)+$、((a)*)*），在长输入上指数回溯冻结 UI。
 * 只做线性扫描（转义 / 字符类 / 括号栈），编译与执行仍留给调用方。
 * @param pattern 用户填写的断言正则（未编译）
 * @returns 风险说明；null 表示未发现危险结构
 */
export function unsafeAssertionPatternReason(pattern: string): string | null {
  if (pattern.length > MAX_ASSERTION_REGEX_LENGTH) {
    return `正则长度超过 ${MAX_ASSERTION_REGEX_LENGTH} 字符限制，已跳过`;
  }
  // 栈中每项：该分组体内是否已出现量词 / 分支 / 被量词修饰的子分组
  const riskyGroups: boolean[] = [];
  let risky = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '\\') {
      // 转义字符整体跳过；\1 一类反向引用被量词修饰时同样是多路径匹配
      const next = pattern[i + 1];
      if (next && /[1-9]/.test(next) && isQuantifier(pattern[i + 2] ?? '')) risky = true;
      i += 1;
      continue;
    }
    if (c === '[') {
      // 字符类里的 + * | ( ) 都是字面量，跳到闭合位置
      i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      continue;
    }
    if (c === '(') {
      riskyGroups.push(false);
      continue;
    }
    if (c === '|') {
      if (riskyGroups.length > 0) riskyGroups[riskyGroups.length - 1] = true;
      continue;
    }
    if (isQuantifier(c)) {
      if (riskyGroups.length > 0) riskyGroups[riskyGroups.length - 1] = true;
      continue;
    }
    if (c === ')') {
      const bodyRisky = riskyGroups.pop() ?? false;
      const quantified = isQuantifier(pattern[i + 1] ?? '');
      if (quantified) {
        // 外层分组里出现了被量词修饰的子分组，同样可以重叠匹配
        if (riskyGroups.length > 0) riskyGroups[riskyGroups.length - 1] = true;
        if (bodyRisky) risky = true;
      }
    }
  }
  return risky ? '正则包含重叠量词/分支（如 (.+)+、(a|aa)+），存在 ReDoS 风险，已跳过' : null;
}

/** 校验断言正则是否安全（长度 + 重叠匹配结构）；不安全时返回拒绝原因 */
function checkSafeRegexPattern(pattern: string): { ok: true } | { ok: false; reason: string } {
  const reason = unsafeAssertionPatternReason(pattern);
  if (reason) return { ok: false, reason };
  return { ok: true };
}

/** 按点号路径从解析后的 JSON 取值（data.user.id；支持数组下标 data.items.0.name） */
export function getByPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((cur, key) => {
    if (cur == null) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(key)) return cur[Number(key)];
    if (typeof cur === 'object') return (cur as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

/** 执行全部启用的断言，返回逐条结果（响应体 JSON 只解析一次） */
export function runAssertions(
  tests: ApiAssertion[] | undefined,
  response: ApiResponseResult
): ApiAssertionResult[] {
  if (!tests || tests.length === 0) return [];
  const enabled = tests.filter((t) => t.enabled);
  if (enabled.length === 0) return [];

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

  return enabled.map((assertion) => {
    const base = { assertion };
    try {
      switch (assertion.type) {
        case 'status': {
          const expected = Number(assertion.target);
          const passed = response.ok && response.status === expected;
          return { ...base, passed, actual: String(response.status) };
        }
        case 'jsonPathExists': {
          const value = getByPath(getJson(), assertion.target);
          const passed = value !== undefined && value !== null;
          return {
            ...base,
            passed,
            actual: value === undefined || value === null ? '(不存在)' : JSON.stringify(value)
          };
        }
        case 'jsonPathEquals': {
          const raw = getByPath(getJson(), assertion.target);
          const actual = raw === undefined || raw === null ? '(不存在)' : JSON.stringify(raw);
          // 宽松比较：String(200) === '200'、String('abc') === 'abc'
          const passed = raw !== undefined && raw !== null && String(raw) === assertion.expected;
          return { ...base, passed, actual };
        }
        case 'bodyContains': {
          const passed = response.bodyText.includes(assertion.target);
          return { ...base, passed, actual: passed ? '已包含' : '未包含' };
        }
        case 'bodyMatches': {
          const check = checkSafeRegexPattern(assertion.target);
          if (!check.ok) {
            return { ...base, passed: false, actual: '', error: check.reason };
          }
          if (response.bodyText.length > MAX_ASSERTION_BODY_CHARS) {
            return {
              ...base,
              passed: false,
              actual: '',
              error: `响应体超过 ${MAX_ASSERTION_BODY_CHARS / 1024}KB，bodyMatches 已跳过`
            };
          }
          const re = new RegExp(assertion.target);
          const passed = re.test(response.bodyText);
          return { ...base, passed, actual: passed ? '已匹配' : '未匹配' };
        }
        default:
          return { ...base, passed: false, actual: '', error: '未知断言类型' };
      }
    } catch (error) {
      return {
        ...base,
        passed: false,
        actual: '',
        error: messageOf(error)
      };
    }
  });
}
