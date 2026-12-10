import { describe, expect, it } from 'vitest';
import { isInsecureTls, tlsOptionsFingerprint } from './tlsOptions';

/** PEM 内容摘要形态：sha256 前 16 位 hex（只落哈希，不落明文） */
const DIGEST_RE = /^[0-9a-f]{16}$/;

describe('tlsOptionsFingerprint（连接池幂等比较依据）', () => {
  it('未启用 TLS（undefined）→ 空串，与「无额外配置」等价', () => {
    expect(tlsOptionsFingerprint(undefined)).toBe('');
  });

  it('无证书时只反映校验策略：verify / insecure 摘要不同', () => {
    expect(tlsOptionsFingerprint({ rejectUnauthorized: true })).toBe('verify:::');
    expect(tlsOptionsFingerprint({ rejectUnauthorized: false })).toBe('insecure:::');
  });

  it('按 verify 策略 / ca / cert / key 的顺序记录内容摘要', () => {
    const fp = tlsOptionsFingerprint({
      rejectUnauthorized: true,
      ca: 'x'.repeat(10),
      cert: 'y'.repeat(20),
      key: 'z'.repeat(30)
    });
    const [mode, ca, cert, key] = fp.split(':');
    expect(mode).toBe('verify');
    expect(DIGEST_RE.test(ca)).toBe(true);
    expect(DIGEST_RE.test(cert)).toBe(true);
    expect(DIGEST_RE.test(key)).toBe(true);
    // 三段内容各不相同 → 摘要也不能撞在一起
    expect(new Set([ca, cert, key]).size).toBe(3);
  });

  it('缺少的证书留空位，不与他人混淆', () => {
    const caOnly = tlsOptionsFingerprint({
      rejectUnauthorized: false,
      ca: 'x'.repeat(5)
    }).split(':');
    expect(caOnly).toHaveLength(4);
    expect(DIGEST_RE.test(caOnly[1])).toBe(true);
    expect(caOnly[2]).toBe('');
    expect(caOnly[3]).toBe('');

    const keyOnly = tlsOptionsFingerprint({
      rejectUnauthorized: false,
      key: 'k'.repeat(7)
    }).split(':');
    expect(keyOnly[1]).toBe('');
    expect(keyOnly[2]).toBe('');
    expect(DIGEST_RE.test(keyOnly[3])).toBe(true);
  });

  it('同长度换证书 → 摘要必须变化（证书轮换要触发重建，不能只比长度）', () => {
    const before = tlsOptionsFingerprint({ rejectUnauthorized: true, ca: 'A'.repeat(10) });
    const after = tlsOptionsFingerprint({ rejectUnauthorized: true, ca: 'B'.repeat(10) });
    expect(after).not.toBe(before);
  });

  it('不落明文证书内容（摘要里不含 PEM 正文，也不含原文长度）', () => {
    const pem = '-----BEGIN CERTIFICATE-----SECRETBODY-----END CERTIFICATE-----';
    const fp = tlsOptionsFingerprint({ rejectUnauthorized: true, ca: pem });
    expect(fp).not.toContain('SECRETBODY');
    expect(fp).not.toContain(String(pem.length));
  });
});

describe('isInsecureTls', () => {
  it('undefined（未启用 TLS）不算放宽：返回 false', () => {
    expect(isInsecureTls(undefined)).toBe(false);
  });
  it('rejectUnauthorized=false → true；true → false', () => {
    expect(isInsecureTls({ rejectUnauthorized: false })).toBe(true);
    expect(isInsecureTls({ rejectUnauthorized: true })).toBe(false);
  });
});
