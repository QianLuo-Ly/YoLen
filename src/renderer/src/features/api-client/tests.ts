import type { ApiAssertion, ApiAssertionResult, ApiResponseResult } from '@shared/types';

/** 按点号路径从解析后的 JSON 取值（data.user.id；支持数组下标 data.items.0.name） */
function getByPath(obj: unknown, path: string): unknown {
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
          const passed =
            raw !== undefined && raw !== null && String(raw) === assertion.expected;
          return { ...base, passed, actual };
        }
        case 'bodyContains': {
          const passed = response.bodyText.includes(assertion.target);
          return { ...base, passed, actual: passed ? '已包含' : '未包含' };
        }
        case 'bodyMatches': {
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
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
}
