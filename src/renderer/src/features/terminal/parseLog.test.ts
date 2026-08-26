import { describe, expect, it } from 'vitest';
import { extractTraceId, parseLogRequest } from './parseLog';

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
