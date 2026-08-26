import { describe, expect, it } from 'vitest';
import { genCurl, genFetch, genPython } from './genCode';
import type { ApiRequestItem } from '@shared/types';

type GenReq = Pick<ApiRequestItem, 'method' | 'url' | 'params' | 'headers' | 'body'>;

function makeReq(overrides: Partial<GenReq> = {}): GenReq {
  return {
    method: 'POST',
    url: 'https://api.example.com/x',
    params: [],
    headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
    body: { type: 'json', content: '{"a":1}' },
    ...overrides
  };
}

describe('genCurl', () => {
  it('生成 curl 命令（URL/头/体）', () => {
    const out = genCurl(makeReq());
    expect(out).toContain('curl -X POST');
    expect(out).toContain("'https://api.example.com/x'");
    expect(out).toContain("-H 'Content-Type: application/json'");
    expect(out).toContain("-d '{\"a\":1}'");
  });

  it('body 内单引号正确转义（防 shell 注入）', () => {
    const out = genCurl(makeReq({ body: { type: 'text', content: "it's" } }));
    expect(out).toContain("'it'\\''s'");
  });
});

describe('genFetch', () => {
  it('生成 fetch 代码并转义 JS 字符串', () => {
    const out = genFetch(makeReq());
    expect(out).toContain("fetch('https://api.example.com/x', {");
    expect(out).toContain("method: 'POST'");
    expect(out).toContain("'Content-Type': 'application/json'");
    expect(out).toContain("body: '{\"a\":1}'");
  });

  it('无 headers / 无 body 时省略对应字段', () => {
    const out = genFetch(makeReq({ headers: [], body: { type: 'none', content: '' } }));
    expect(out).not.toContain('headers:');
    expect(out).not.toContain('body:');
  });
});

describe('genPython', () => {
  it('生成 requests 代码', () => {
    const out = genPython(makeReq());
    expect(out).toContain('import requests');
    expect(out).toContain('requests.request(');
    expect(out).toContain('print(resp.status_code, resp.text)');
  });
});
