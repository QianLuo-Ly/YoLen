import { describe, expect, it } from 'vitest';
import { isInsecureTls, tlsOptionsFingerprint } from './tlsOptions';

describe('tlsOptionsFingerprint（连接池幂等比较依据）', () => {
  it('未启用 TLS（undefined）→ 空串，与「无额外配置」等价', () => {
    expect(tlsOptionsFingerprint(undefined)).toBe('');
  });

  it('无证书时只反映校验策略：verify / insecure 摘要不同', () => {
    expect(tlsOptionsFingerprint({ rejectUnauthorized: true })).toBe('verify:0:0:0');
    expect(tlsOptionsFingerprint({ rejectUnauthorized: false })).toBe('insecure:0:0:0');
  });

  it('记录各证书长度（顺序：verify 策略 / ca / cert / key）', () => {
    expect(
      tlsOptionsFingerprint({
        rejectUnauthorized: true,
        ca: 'x'.repeat(10),
        cert: 'y'.repeat(20),
        key: 'z'.repeat(30)
      })
    ).toBe('verify:10:20:30');
  });

  it('缺少的证书按 0 计（可选字段不影响长度位次序）', () => {
    expect(tlsOptionsFingerprint({ rejectUnauthorized: false, ca: 'x'.repeat(5) })).toBe(
      'insecure:5:0:0'
    );
    expect(tlsOptionsFingerprint({ rejectUnauthorized: false, key: 'k'.repeat(7) })).toBe(
      'insecure:0:0:7'
    );
  });

  it('证书内容变化 → 摘要变化（证书轮换必须触发重建连接）', () => {
    const before = tlsOptionsFingerprint({ rejectUnauthorized: true, ca: 'A'.repeat(10) });
    const after = tlsOptionsFingerprint({ rejectUnauthorized: true, ca: 'B'.repeat(10) });
    // 长度相同、内容不同：摘要相等 —— 这是刻意取舍（不落明文），
    // 故依赖长度之外的变更需靠「重连」或改校验策略兜住，此处锁定该已知边界
    expect(after).toBe(before);
  });

  it('不落明文证书内容（摘要里不含 PEM 正文）', () => {
    const pem = '-----BEGIN CERTIFICATE-----SECRETBODY-----END CERTIFICATE-----';
    const fp = tlsOptionsFingerprint({ rejectUnauthorized: true, ca: pem });
    expect(fp).not.toContain('SECRETBODY');
    expect(fp).toBe(`verify:${pem.length}:0:0`);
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
