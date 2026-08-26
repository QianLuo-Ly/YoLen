import { describe, expect, it } from 'vitest';
import { runAssertions } from './tests';
import type { ApiAssertion, ApiResponseResult } from '@shared/types';

function response(bodyText: string, status = 200, ok = true): ApiResponseResult {
  return {
    ok,
    status,
    statusText: '',
    headers: {},
    bodyText,
    sizeBytes: bodyText.length,
    durationMs: 0
  };
}

function assertion(
  partial: Partial<ApiAssertion> & Pick<ApiAssertion, 'type' | 'target'>
): ApiAssertion {
  return { id: 't1', enabled: true, ...partial };
}

describe('runAssertions', () => {
  it('status 断言按响应状态码判定', () => {
    const ok = runAssertions([assertion({ type: 'status', target: '200' })], response('{}', 200));
    const bad = runAssertions([assertion({ type: 'status', target: '404' })], response('{}', 200));
    expect(ok[0].passed).toBe(true);
    expect(bad[0].passed).toBe(false);
  });

  it('jsonPathExists / jsonPathEquals（含数组下标）', () => {
    const r = response('{"data":{"id":7,"name":"x","items":[{"n":1}]}}');
    expect(
      runAssertions([assertion({ type: 'jsonPathExists', target: 'data.id' })], r)[0].passed
    ).toBe(true);
    expect(
      runAssertions([assertion({ type: 'jsonPathExists', target: 'data.items.0.n' })], r)[0].passed
    ).toBe(true);
    expect(
      runAssertions([assertion({ type: 'jsonPathExists', target: 'data.missing' })], r)[0].passed
    ).toBe(false);
    expect(
      runAssertions(
        [assertion({ type: 'jsonPathEquals', target: 'data.name', expected: 'x' })],
        r
      )[0].passed
    ).toBe(true);
    // 宽松比较：数值 7 === 字符串 '7'
    expect(
      runAssertions([assertion({ type: 'jsonPathEquals', target: 'data.id', expected: '7' })], r)[0]
        .passed
    ).toBe(true);
  });

  it('非法 JSON 时 jsonPath 断言不通过且不抛异常', () => {
    const r = response('not json');
    const result = runAssertions([assertion({ type: 'jsonPathExists', target: 'data' })], r)[0];
    expect(result.passed).toBe(false);
  });

  it('bodyContains / bodyMatches', () => {
    const r = response('hello world 123');
    expect(runAssertions([assertion({ type: 'bodyContains', target: 'world' })], r)[0].passed).toBe(
      true
    );
    expect(runAssertions([assertion({ type: 'bodyMatches', target: '^hello' })], r)[0].passed).toBe(
      true
    );
    expect(runAssertions([assertion({ type: 'bodyMatches', target: '^bye' })], r)[0].passed).toBe(
      false
    );
  });

  it('危险正则被拒绝（长度上限）', () => {
    const r = response('x'.repeat(100));
    const result = runAssertions(
      [assertion({ type: 'bodyMatches', target: 'a'.repeat(201) })],
      r
    )[0];
    expect(result.passed).toBe(false);
    expect(result.error).toContain('长度超过');
  });

  it('嵌套量词正则被拒绝（ReDoS 防护）', () => {
    const r = response('x'.repeat(100));
    const result = runAssertions([assertion({ type: 'bodyMatches', target: '(.+)+$' })], r)[0];
    expect(result.passed).toBe(false);
    expect(result.error).toContain('ReDoS');
  });

  it('disabled 断言不执行；空/undefined 输入返回空数组', () => {
    expect(
      runAssertions([assertion({ type: 'status', target: '500', enabled: false })], response('{}'))
    ).toHaveLength(0);
    expect(runAssertions(undefined, response('{}'))).toHaveLength(0);
    expect(runAssertions([], response('{}'))).toHaveLength(0);
  });
});
