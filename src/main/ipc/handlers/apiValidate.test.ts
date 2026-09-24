import { describe, expect, it } from 'vitest';
import {
  checkApiRequest,
  MAX_PAIRS,
  MAX_PAIR_KEY_LEN,
  MAX_PAIR_VALUE_LEN,
  MAX_REQUEST_BODY_LEN,
  MAX_URL_LEN
} from './apiValidate';

/** 构造一份合法请求：各用例在此基础上只改被测字段，避免误判 */
function validRequest(): Record<string, unknown> {
  return {
    method: 'GET',
    url: 'https://example.com/api',
    params: [{ key: 'page', value: '1', enabled: true }],
    headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
    body: { type: 'none', content: '' }
  };
}

/** 生成指定条数的键值对 */
function pairs(count: number): Array<{ key: string; value: string; enabled: boolean }> {
  return Array.from({ length: count }, (_, i) => ({
    key: `k${i}`,
    value: 'v',
    enabled: true
  }));
}

describe('checkApiRequest', () => {
  it('接受合法请求', () => {
    expect(checkApiRequest(validRequest())).toBeNull();
  });

  it('接受带认证配置的请求', () => {
    expect(
      checkApiRequest({ ...validRequest(), auth: { type: 'bearer', bearer: { token: 't' } } })
    ).toBeNull();
    expect(
      checkApiRequest({
        ...validRequest(),
        auth: { type: 'basic', basic: { username: 'u', password: 'p' } }
      })
    ).toBeNull();
    expect(checkApiRequest({ ...validRequest(), auth: { type: 'none' } })).toBeNull();
    // auth 允许缺省 / 显式 null（未配置认证）
    const noAuth = validRequest();
    delete noAuth.auth;
    expect(checkApiRequest(noAuth)).toBeNull();
    expect(checkApiRequest({ ...validRequest(), auth: null })).toBeNull();
  });

  it('拒绝非对象入参', () => {
    for (const bad of [null, undefined, 'x', 42, [], true]) {
      expect(checkApiRequest(bad)).toBe('请求数据不合法');
    }
  });

  it('校验 URL：非字符串 / 空 / 纯空白 / 超长', () => {
    expect(checkApiRequest({ ...validRequest(), url: undefined })).toBe('请求地址不能为空');
    expect(checkApiRequest({ ...validRequest(), url: '' })).toBe('请求地址不能为空');
    expect(checkApiRequest({ ...validRequest(), url: '   ' })).toBe('请求地址不能为空');
    expect(checkApiRequest({ ...validRequest(), url: 123 })).toBe('请求地址不能为空');
    const long = `https://example.com/${'a'.repeat(MAX_URL_LEN)}`;
    expect(checkApiRequest({ ...validRequest(), url: long })).toBe(
      `请求地址过长（上限 ${MAX_URL_LEN} 字符）`
    );
  });

  it('方法走白名单（大小写敏感，非枚举值一律拒绝）', () => {
    expect(checkApiRequest({ ...validRequest(), method: 'get' })).toBe('不支持的请求方法：get');
    expect(checkApiRequest({ ...validRequest(), method: 'TRACE' })).toBe('不支持的请求方法：TRACE');
    expect(checkApiRequest({ ...validRequest(), method: undefined })).toBe(
      '不支持的请求方法：undefined'
    );
    for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
      expect(checkApiRequest({ ...validRequest(), method: m })).toBeNull();
    }
  });

  it('校验查询参数与请求头：必须是数组', () => {
    expect(checkApiRequest({ ...validRequest(), params: undefined })).toBe('查询参数必须是数组');
    expect(checkApiRequest({ ...validRequest(), params: {} })).toBe('查询参数必须是数组');
    expect(checkApiRequest({ ...validRequest(), headers: undefined })).toBe('请求头必须是数组');
    expect(checkApiRequest({ ...validRequest(), headers: 'x' })).toBe('请求头必须是数组');
  });

  it('校验键值对条数上限', () => {
    expect(checkApiRequest({ ...validRequest(), params: pairs(MAX_PAIRS) })).toBeNull();
    expect(checkApiRequest({ ...validRequest(), params: pairs(MAX_PAIRS + 1) })).toBe(
      `查询参数数量不能超过 ${MAX_PAIRS} 条`
    );
    expect(checkApiRequest({ ...validRequest(), headers: pairs(MAX_PAIRS + 1) })).toBe(
      `请求头数量不能超过 ${MAX_PAIRS} 条`
    );
  });

  it('校验键值对单项形状与长度上限', () => {
    expect(checkApiRequest({ ...validRequest(), headers: [null] })).toBe('请求头项格式不合法');
    expect(checkApiRequest({ ...validRequest(), headers: [] })).toBeNull();
    expect(checkApiRequest({ ...validRequest(), headers: [{ key: 1, value: 'v' }] })).toBe(
      '请求头的键不合法'
    );
    expect(checkApiRequest({ ...validRequest(), headers: [{ key: 'k', value: 1 }] })).toBe(
      '请求头的值不合法'
    );
    // 边界：恰好达到上限应通过，超过 1 个字符应拒绝
    const okKey = 'k'.repeat(MAX_PAIR_KEY_LEN);
    const okValue = 'v'.repeat(MAX_PAIR_VALUE_LEN);
    expect(
      checkApiRequest({ ...validRequest(), headers: [{ key: okKey, value: okValue }] })
    ).toBeNull();
    expect(
      checkApiRequest({ ...validRequest(), headers: [{ key: `${okKey}k`, value: 'v' }] })
    ).toBe('请求头的键不合法');
    expect(
      checkApiRequest({ ...validRequest(), headers: [{ key: 'k', value: `${okValue}v` }] })
    ).toBe('请求头的值不合法');
  });

  it('校验请求体：结构 / 类型白名单 / 内容', () => {
    expect(checkApiRequest({ ...validRequest(), body: undefined })).toBe('请求体格式不合法');
    expect(checkApiRequest({ ...validRequest(), body: null })).toBe('请求体格式不合法');
    expect(checkApiRequest({ ...validRequest(), body: 'x' })).toBe('请求体格式不合法');
    expect(checkApiRequest({ ...validRequest(), body: { type: 'xml', content: '' } })).toBe(
      '不支持的请求体类型：xml'
    );
    expect(checkApiRequest({ ...validRequest(), body: { type: 'json' } })).toBe('请求体内容不合法');
    expect(checkApiRequest({ ...validRequest(), body: { type: 'json', content: 1 } })).toBe(
      '请求体内容不合法'
    );
    for (const t of ['none', 'json', 'text', 'form']) {
      expect(checkApiRequest({ ...validRequest(), body: { type: t, content: '{}' } })).toBeNull();
    }
  });

  it('拒绝超限请求体（防止一次 invoke 灌入超大 body）', () => {
    const tooBig = 'a'.repeat(MAX_REQUEST_BODY_LEN + 1);
    expect(checkApiRequest({ ...validRequest(), body: { type: 'text', content: tooBig } })).toBe(
      `请求体过大（上限 ${MAX_REQUEST_BODY_LEN / 1024 / 1024}MB）`
    );
  });

  it('校验认证配置', () => {
    expect(checkApiRequest({ ...validRequest(), auth: 'x' })).toBe('认证配置不合法');
    expect(checkApiRequest({ ...validRequest(), auth: [] })).toBe('认证配置不合法');
    expect(checkApiRequest({ ...validRequest(), auth: {} })).toBe('认证配置不合法');
    expect(checkApiRequest({ ...validRequest(), auth: { type: 'oauth2' } })).toBe('认证配置不合法');
  });
});
