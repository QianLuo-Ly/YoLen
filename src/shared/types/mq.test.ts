import { describe, expect, it } from 'vitest';
import { KAFKA_SASL_MECHANISMS, isKafkaSaslMechanism, normalizeKafkaSaslMechanism } from './index';

describe('normalizeKafkaSaslMechanism（SASL 机制归一）', () => {
  it('三种白名单机制原样返回', () => {
    expect(normalizeKafkaSaslMechanism('plain')).toBe('plain');
    expect(normalizeKafkaSaslMechanism('scram-sha-256')).toBe('scram-sha-256');
    expect(normalizeKafkaSaslMechanism('scram-sha-512')).toBe('scram-sha-512');
  });

  it('未设置（旧配置无该字段）→ 回退 plain，与 kafkajs 隐含默认一致', () => {
    expect(normalizeKafkaSaslMechanism(undefined)).toBe('plain');
    expect(normalizeKafkaSaslMechanism(null)).toBe('plain');
    expect(normalizeKafkaSaslMechanism('')).toBe('plain');
  });

  it('白名单外的值一律回退 plain（绝不把未校验字符串塞进驱动）', () => {
    expect(normalizeKafkaSaslMechanism('SCRAM-SHA-256')).toBe('plain');
    expect(normalizeKafkaSaslMechanism('scram-sha256')).toBe('plain');
    expect(normalizeKafkaSaslMechanism('gssapi')).toBe('plain');
    expect(normalizeKafkaSaslMechanism('oauthbearer')).toBe('plain');
    expect(normalizeKafkaSaslMechanism(256)).toBe('plain');
    expect(normalizeKafkaSaslMechanism({ mechanism: 'plain' })).toBe('plain');
  });

  it('isKafkaSaslMechanism 与选项清单同源（清单加项不会被判定漏掉）', () => {
    for (const { value } of KAFKA_SASL_MECHANISMS) {
      expect(isKafkaSaslMechanism(value)).toBe(true);
      expect(normalizeKafkaSaslMechanism(value)).toBe(value);
    }
    expect(KAFKA_SASL_MECHANISMS).toHaveLength(3);
    expect(KAFKA_SASL_MECHANISMS[0]?.label).toBe('PLAIN');
  });
});
