import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_FINGERPRINT_LEN,
  fingerprintOf,
  hostKeyId,
  sanitizeKnownHosts
} from './sshFingerprint';

describe('hostKeyId（主机标识，与 known_hosts 记录键一致）', () => {
  it('域名 / IPv4：host:port', () => {
    expect(hostKeyId('example.com', 22)).toBe('example.com:22');
    expect(hostKeyId('10.0.0.1', 2222)).toBe('10.0.0.1:2222');
  });

  it('IPv6 字面量加方括号（否则最后一个冒号会与端口分隔符歧义）', () => {
    expect(hostKeyId('::1', 22)).toBe('[::1]:22');
    expect(hostKeyId('2001:db8::1', 22)).toBe('[2001:db8::1]:22');
  });

  it('已带方括号的 IPv6 不重复包裹', () => {
    expect(hostKeyId('[::1]', 22)).toBe('[::1]:22');
  });
});

describe('fingerprintOf（OpenSSH SHA256 指纹格式）', () => {
  it('输出 SHA256: 前缀 + base64 去尾部 padding，与 ssh-keygen -lf 一致', () => {
    const key = Buffer.from('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI-vXv6jf test@host');
    const expected = `SHA256:${createHash('sha256')
      .update(key)
      .digest('base64')
      .replace(/=+$/, '')}`;
    expect(fingerprintOf(key)).toBe(expected);
    expect(fingerprintOf(key)).not.toMatch(/=$/);
    expect(fingerprintOf(key).startsWith('SHA256:')).toBe(true);
  });

  it('同一公钥稳定可复现，不同公钥必然不同', () => {
    const a = Buffer.from('key-a');
    const b = Buffer.from('key-b');
    expect(fingerprintOf(a)).toBe(fingerprintOf(a));
    expect(fingerprintOf(a)).not.toBe(fingerprintOf(b));
  });

  it('空公钥也产出合法指纹（不抛异常；由调用方判定是否可信）', () => {
    expect(fingerprintOf(Buffer.alloc(0))).toBe(
      `SHA256:${createHash('sha256').update(Buffer.alloc(0)).digest('base64').replace(/=+$/, '')}`
    );
  });
});

describe('sanitizeKnownHosts（落盘记录的自愈清洗）', () => {
  it('合法记录原样保留', () => {
    const raw = { 'example.com:22': 'SHA256:abc', '[::1]:22': 'SHA256:def' };
    expect(sanitizeKnownHosts(raw)).toEqual(raw);
  });

  it('非对象 / 数组 / null → 空记录（不抛异常）', () => {
    expect(sanitizeKnownHosts(null)).toEqual({});
    expect(sanitizeKnownHosts(undefined)).toEqual({});
    expect(sanitizeKnownHosts('x')).toEqual({});
    expect(sanitizeKnownHosts([])).toEqual({});
    expect(sanitizeKnownHosts(42)).toEqual({});
  });

  it('逐条过滤非法项，而非整表作废（单条坏了不该让全部主机失忆）', () => {
    const out = sanitizeKnownHosts({
      'good:22': 'SHA256:ok',
      'num-value:22': 123,
      'empty-value:22': '',
      '': 'SHA256:x',
      'long-value:22': 'x'.repeat(MAX_FINGERPRINT_LEN + 1)
    });
    expect(out).toEqual({ 'good:22': 'SHA256:ok' });
  });

  it('超长主机标识丢弃（含端口总计上限 512）', () => {
    const out = sanitizeKnownHosts({
      // 513 字符（509 + ':22' = 512 通过；510 + ':22' = 513 丢弃）
      [`${'h'.repeat(510)}:22`]: 'SHA256:x',
      [`${'h'.repeat(509)}:22`]: 'SHA256:x'
    });
    expect(Object.keys(out)).toEqual([`${'h'.repeat(509)}:22`]);
  });

  it('指纹恰为上限长度保留（边界含端）', () => {
    const fp = 'x'.repeat(MAX_FINGERPRINT_LEN);
    expect(sanitizeKnownHosts({ 'host:22': fp })).toEqual({ 'host:22': fp });
  });

  it('返回全新对象（不共享入参引用，避免污染磁盘读出的原对象）', () => {
    const raw = { 'host:22': 'SHA256:x' };
    const out = sanitizeKnownHosts(raw);
    expect(out).not.toBe(raw);
    expect(sanitizeKnownHosts(raw)).toEqual(raw);
  });
});
