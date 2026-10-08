import { describe, expect, it } from 'vitest';
import { extractLogValues, extractTraceId, parseLogRequest } from './parseLog';

describe('parseLogRequest', () => {
  it('解析绝对 URL（剥离尾部状态码/耗时/标点）', () => {
    expect(
      parseLogRequest('2026-08-01 10:00:00 GET https://api.example.com/users 200 12ms')
    ).toEqual({ method: 'GET', url: 'https://api.example.com/users' });
    expect(parseLogRequest('GET https://api.example.com/x),')).toEqual({
      method: 'GET',
      url: 'https://api.example.com/x'
    });
  });

  it('解析相对路径并补默认本地地址', () => {
    expect(parseLogRequest('POST /api/login')).toEqual({
      method: 'POST',
      url: 'http://localhost:3000/api/login'
    });
  });

  it('方法大小写不敏感', () => {
    expect(parseLogRequest('get /x')?.method).toBe('GET');
    expect(parseLogRequest('DELETE https://a.b/c')?.method).toBe('DELETE');
  });

  it('无 HTTP 请求的日志行返回 null', () => {
    expect(parseLogRequest('2026-08-01 10:00:00 ERROR connection refused')).toBeNull();
    expect(parseLogRequest('')).toBeNull();
  });
});

describe('extractTraceId', () => {
  it('trace_id / trace-id / traceId 字段', () => {
    expect(extractTraceId('trace_id=abc12345')).toBe('abc12345');
    expect(extractTraceId('trace-id: def67890abc')).toBe('def67890abc');
    expect(extractTraceId('traceId = ghijklmn')).toBe('ghijklmn');
  });

  it('裸 32 位 hex', () => {
    expect(extractTraceId('request 0123456789abcdef0123456789abcdef done')).toBe(
      '0123456789abcdef0123456789abcdef'
    );
  });

  it('无匹配返回 null', () => {
    expect(extractTraceId('no trace here')).toBeNull();
    expect(extractTraceId('trace_id=')).toBeNull();
  });
});

describe('extractLogValues', () => {
  it('无匹配返回空数组（不臆造值）', () => {
    expect(extractLogValues('2026-08-01 10:00:00 ERROR connection refused')).toEqual([]);
    expect(extractLogValues('')).toEqual([]);
    expect(extractLogValues('hello world')).toEqual([]);
  });

  it('提取带标签的 id（_id / Id / -id）', () => {
    expect(extractLogValues('order_id=123456')).toEqual(['123456']);
    expect(extractLogValues('userId: abc123def')).toEqual(['abc123def']);
    expect(extractLogValues('user-id abc123def')).toEqual(['abc123def']);
  });

  it('提取 32 / 16 位 hex 与独立数字串', () => {
    expect(extractLogValues('request 0123456789abcdef0123456789abcdef done')).toContain(
      '0123456789abcdef0123456789abcdef'
    );
    expect(extractLogValues('obj 0123456789abcdef end')).toEqual(['0123456789abcdef']);
    expect(extractLogValues('processed 9876543210 records')).toEqual(['9876543210']);
  });

  it('按可信度排序：UUID 优先于数字串，且不含 UUID 内部的数字片段', () => {
    expect(extractLogValues('id 12345678-1234-1234-1234-123456789abc order 7654321')).toEqual([
      '12345678-1234-1234-1234-123456789abc',
      '7654321'
    ]);
  });

  it('去重：同一条值出现两次只保留一次', () => {
    expect(extractLogValues('order_id=12345 retry order_id=12345')).toEqual(['12345']);
  });

  it('丢弃超过 128 字符的候选', () => {
    expect(extractLogValues(`order_id=${'a'.repeat(129)}`)).toEqual([]);
    // 恰好 128 字符仍保留
    expect(extractLogValues(`order_id=${'a'.repeat(128)}`)).toEqual(['a'.repeat(128)]);
  });

  it('最多返回 max 条', () => {
    expect(extractLogValues('1'.repeat(6) + ' ' + '2'.repeat(6) + ' ' + '3'.repeat(6), 2)).toEqual([
      '111111',
      '222222'
    ]);
  });
});
