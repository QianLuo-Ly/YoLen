import { describe, expect, it } from 'vitest';
import type { ApiExtractRule, ApiResponseResult } from '@shared/types';
import { mergeEnvVars, resolveExtractValues } from './extract';

function response(over: Partial<ApiResponseResult> = {}): ApiResponseResult {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'application/json', 'X-Token': 'tok_123' },
    bodyText: '{"data":{"user":{"id":7}},"items":[{"name":"a"},{"name":"b"}]}',
    sizeBytes: 0,
    durationMs: 0,
    ...over
  };
}

function rule(over: Partial<ApiExtractRule>): ApiExtractRule {
  return {
    id: 'r1',
    source: 'body',
    path: 'data.user.id',
    variable: 'uid',
    enabled: true,
    ...over
  };
}

describe('resolveExtractValues', () => {
  it('body 点号路径取值（含数组下标）', () => {
    const out = resolveExtractValues(
      [
        rule({ path: 'data.user.id', variable: 'uid' }),
        rule({ id: 'r2', path: 'items.1.name', variable: 'n' })
      ],
      response()
    );
    expect(out).toEqual([
      { key: 'uid', value: '7' },
      { key: 'n', value: 'b' }
    ]);
  });

  it('header 提取大小写不敏感', () => {
    const out = resolveExtractValues(
      [rule({ source: 'header', path: 'x-token', variable: 'token' })],
      response()
    );
    expect(out).toEqual([{ key: 'token', value: 'tok_123' }]);
  });

  it('对象/数组值 JSON 化', () => {
    const out = resolveExtractValues([rule({ path: 'data.user', variable: 'user' })], response());
    expect(out).toEqual([{ key: 'user', value: '{"id":7}' }]);
  });

  it('未命中的路径 / 头被跳过（不用空值覆盖）', () => {
    const out = resolveExtractValues(
      [
        rule({ path: 'data.missing', variable: 'x' }),
        rule({ id: 'r2', source: 'header', path: 'nope', variable: 'y' })
      ],
      response()
    );
    expect(out).toEqual([]);
  });

  it('停用规则 / 空变量名 / 空路径被忽略', () => {
    const out = resolveExtractValues(
      [
        rule({ enabled: false }),
        rule({ id: 'r2', variable: '   ' }),
        rule({ id: 'r3', path: '  ' })
      ],
      response()
    );
    expect(out).toEqual([]);
  });

  it('响应体非 JSON 时 body 规则跳过，header 仍可用', () => {
    const out = resolveExtractValues(
      [
        rule({ path: 'a.b', variable: 'x' }),
        rule({ id: 'r2', source: 'header', path: 'x-token', variable: 't' })
      ],
      response({ bodyText: 'not json' })
    );
    expect(out).toEqual([{ key: 't', value: 'tok_123' }]);
  });

  it('rules 为空 / undefined 返回空数组', () => {
    expect(resolveExtractValues(undefined, response())).toEqual([]);
    expect(resolveExtractValues([], response())).toEqual([]);
  });
});

describe('mergeEnvVars', () => {
  it('同名覆盖、新名追加、保持顺序', () => {
    const merged = mergeEnvVars(
      [
        { key: 'a', value: '1' },
        { key: 'b', value: '2' }
      ],
      [
        { key: 'a', value: '9' },
        { key: 'c', value: '3' }
      ]
    );
    expect(merged).toEqual([
      { key: 'a', value: '9' },
      { key: 'b', value: '2' },
      { key: 'c', value: '3' }
    ]);
  });

  it('无更新时返回原集合（引用不变）', () => {
    const current = [{ key: 'a', value: '1' }];
    expect(mergeEnvVars(current, [])).toBe(current);
  });
});
