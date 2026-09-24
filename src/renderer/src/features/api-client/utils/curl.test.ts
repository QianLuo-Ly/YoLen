import { describe, expect, it } from 'vitest';
import { parseCurl } from './curl';
import type { ParsedCurl } from './curl';

/** 解析成功则返回 ParsedCurl，失败抛错（测试内类型收窄用） */
function expectParsed(r: ParsedCurl | { error: string }): ParsedCurl {
  if ('error' in r) throw new Error(r.error);
  return r;
}

describe('parseCurl', () => {
  it('解析基础 GET', () => {
    const r = parseCurl('curl https://api.example.com/users');
    expect(r).toEqual({
      method: 'GET',
      url: 'https://api.example.com/users',
      headers: [],
      body: { type: 'text', content: '' }
    });
  });

  it('解析 -X POST + -H + -d（JSON body 判型）', () => {
    const parsed = expectParsed(
      parseCurl(
        `curl -X POST 'https://api.example.com/x' -H 'Content-Type: application/json' -d '{"a":1}'`
      )
    );
    expect(parsed.method).toBe('POST');
    expect(parsed.url).toBe('https://api.example.com/x');
    expect(parsed.headers).toContainEqual({
      key: 'Content-Type',
      value: 'application/json',
      enabled: true
    });
    expect(parsed.body).toEqual({ type: 'json', content: '{"a":1}' });
  });

  it('-d 多段以 & 连接（form-urlencoded 语义，不丢分隔符）', () => {
    const parsed = expectParsed(parseCurl("curl -d 'a=1' -d 'b=2' https://api.example.com/x"));
    expect(parsed.body.content).toBe('a=1&b=2');
    // form 语义自动补 Content-Type
    expect(parsed.headers).toContainEqual({
      key: 'Content-Type',
      value: 'application/x-www-form-urlencoded',
      enabled: true
    });
  });

  it('-u 生成 Basic Authorization（UTF-8 安全编码）', () => {
    const parsed = expectParsed(parseCurl("curl -u 'admin:secret' https://api.example.com/x"));
    const auth = parsed.headers.find((h) => h.key === 'Authorization');
    expect(auth?.value).toBe('Basic ' + Buffer.from('admin:secret').toString('base64'));
  });

  it('布尔开关不消费值（-s 后紧跟 URL 不丢 URL）', () => {
    const parsed = expectParsed(parseCurl('curl -s https://api.example.com/x'));
    expect(parsed.url).toBe('https://api.example.com/x');
  });

  it('PowerShell 续行（^ 换行）与转义', () => {
    const parsed = expectParsed(
      parseCurl(
        'curl ^\n  -X POST "https://api.example.com/x" ^\n  -H "Content-Type: application/json"'
      )
    );
    expect(parsed.method).toBe('POST');
    expect(parsed.url).toBe('https://api.example.com/x');
    expect(parsed.headers).toContainEqual({
      key: 'Content-Type',
      value: 'application/json',
      enabled: true
    });
  });

  it('非法协议 / 缺失 URL 报错', () => {
    expect(parseCurl('curl ftp://example.com/x')).toEqual({
      error: 'URL 必须以 http:// 或 https:// 开头'
    });
    expect(parseCurl('curl -X GET')).toEqual({ error: '未找到请求 URL' });
  });
});
