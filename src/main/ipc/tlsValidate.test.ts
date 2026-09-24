import { describe, expect, it } from 'vitest';
import { TLS_PEM_CIPHER_MAX_LEN } from '@shared/types';
import { checkTlsFields } from './tlsValidate';

describe('checkTlsFields（TLS 扩展字段，db / mq 两侧共用同一份判定）', () => {
  it('空对象通过（未做任何 TLS 配置 = 历史行为，零回归）', () => {
    expect(checkTlsFields({})).toBeNull();
  });

  it('tlsMode 白名单：verify / insecure 通过', () => {
    expect(checkTlsFields({ tlsMode: 'verify' })).toBeNull();
    expect(checkTlsFields({ tlsMode: 'insecure' })).toBeNull();
  });

  it('tlsMode 未设置（undefined / null）合法，回退由 resolveTlsMode 决定', () => {
    expect(checkTlsFields({ tlsMode: undefined })).toBeNull();
    expect(checkTlsFields({ tlsMode: null })).toBeNull();
  });

  it('tlsMode 越界值拒绝（白名单，绝不把未校验字符串塞进驱动）', () => {
    expect(checkTlsFields({ tlsMode: 'strict' })).toBe('不支持的 TLS 校验策略：strict');
    expect(checkTlsFields({ tlsMode: '' })).toBe('不支持的 TLS 校验策略：');
    expect(checkTlsFields({ tlsMode: 1 })).toBe('不支持的 TLS 校验策略：1');
    expect(checkTlsFields({ tlsMode: {} })).toBe('不支持的 TLS 校验策略：[object Object]');
  });

  it('PEM 字段可缺省 / 空串（表单清空后等价于未提供）', () => {
    expect(checkTlsFields({ tlsCa: undefined })).toBeNull();
    expect(checkTlsFields({ tlsCa: null })).toBeNull();
    expect(checkTlsFields({ tlsCa: '' })).toBeNull();
    expect(checkTlsFields({ tlsClientCert: '', tlsClientKey: '' })).toBeNull();
  });

  it('PEM 字段非字符串类型拒绝', () => {
    expect(checkTlsFields({ tlsCa: 42 })).toBe('CA 证书类型不合法');
    expect(checkTlsFields({ tlsClientCert: [] })).toBe('客户端证书类型不合法');
    expect(checkTlsFields({ tlsClientKey: {} })).toBe('客户端私钥类型不合法');
  });

  it('PEM 字段超密文上限拒绝（恰好等于上限通过）', () => {
    const atLimit = 'x'.repeat(TLS_PEM_CIPHER_MAX_LEN);
    expect(checkTlsFields({ tlsCa: atLimit })).toBeNull();
    expect(checkTlsFields({ tlsCa: 'x'.repeat(TLS_PEM_CIPHER_MAX_LEN + 1) })).toBe(
      'CA 证书内容过长'
    );
  });

  it('多字段同时非法时按 Ca → ClientCert → ClientKey 顺序返回首个错误', () => {
    expect(checkTlsFields({ tlsMode: 'nope', tlsCa: 42, tlsClientCert: 43 })).toBe(
      '不支持的 TLS 校验策略：nope'
    );
    expect(checkTlsFields({ tlsCa: 42, tlsClientCert: 43 })).toBe('CA 证书类型不合法');
    expect(checkTlsFields({ tlsClientCert: 43, tlsClientKey: 44 })).toBe('客户端证书类型不合法');
    expect(checkTlsFields({ tlsClientKey: 44 })).toBe('客户端私钥类型不合法');
  });

  it('完整合法组合通过（严格校验 + CA + mTLS 客户端证书/私钥）', () => {
    expect(
      checkTlsFields({
        tlsMode: 'verify',
        tlsCa: 'enc:CA==',
        tlsClientCert: 'enc:CERT==',
        tlsClientKey: 'enc:KEY=='
      })
    ).toBeNull();
  });
});
