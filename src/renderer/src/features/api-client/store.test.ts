import { describe, expect, it } from 'vitest';
import type { ApiRequestItem } from '@shared/types';
import { withRequestDefaults } from './store';

/** 构造最小请求条目（模拟导入文件/旧数据缺字段） */
function minimal(id: string, url: string): ApiRequestItem {
  return { id, name: 'x', kind: 'http', url } as ApiRequestItem;
}

describe('withRequestDefaults（导入/旧数据缺字段时补全形状，防渲染崩溃）', () => {
  it('缺失字段补默认值，已有字段不被覆盖', () => {
    const req = withRequestDefaults(minimal('req_1', 'https://example.com'));
    expect(req.method).toBe('GET');
    expect(req.params).toEqual([]);
    expect(req.headers).toEqual([]);
    expect(req.body).toEqual({ type: 'none', content: '' });
    expect(req.auth).toEqual({ type: 'none' });
    expect(req.tests).toEqual([]);
  });

  it('非数组 params/headers 被替换为空数组（旧数据损坏防护）', () => {
    const req = withRequestDefaults({
      ...minimal('req_2', 'https://example.com'),
      params: 'oops' as never,
      headers: 123 as never
    });
    expect(req.params).toEqual([]);
    expect(req.headers).toEqual([]);
  });

  it('已有有效字段原样保留', () => {
    const req = withRequestDefaults({
      ...minimal('req_3', 'https://example.com'),
      method: 'POST',
      params: [{ key: 'a', value: '1', enabled: true }],
      headers: [{ key: 'X-B', value: '2', enabled: true }],
      body: { type: 'json', content: '{"a":1}' },
      auth: { type: 'bearer', bearer: { token: 't' } },
      tests: [{ id: 't1', type: 'status', target: '200', enabled: true }]
    });
    expect(req.method).toBe('POST');
    expect(req.params).toHaveLength(1);
    expect(req.headers).toHaveLength(1);
    expect(req.body).toEqual({ type: 'json', content: '{"a":1}' });
    expect(req.auth).toEqual({ type: 'bearer', bearer: { token: 't' } });
    expect(req.tests).toHaveLength(1);
  });
});
