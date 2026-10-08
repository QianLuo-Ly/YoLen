import { describe, expect, it } from 'vitest';
import { validateForwardRule } from './forward';
import type { SshForwardRule } from '@shared/types';

function rule(overrides: Partial<SshForwardRule> = {}): SshForwardRule {
  return {
    id: 'rule-1',
    name: '内网 MySQL',
    type: 'local',
    bindHost: '127.0.0.1',
    bindPort: 13306,
    targetHost: '10.0.0.5',
    targetPort: 3306,
    ...overrides
  };
}

describe('validateForwardRule', () => {
  it('接受合法的本地转发', () => {
    expect(validateForwardRule(rule())).toBeNull();
  });

  it('接受合法的远程转发（必须有端口）', () => {
    expect(validateForwardRule(rule({ type: 'remote', bindPort: 8080 }))).toBeNull();
  });

  it('动态转发不要求目标地址', () => {
    expect(
      validateForwardRule(
        rule({ type: 'dynamic', targetHost: '', targetPort: 0, bindPort: 1080 })
      )
    ).toBeNull();
  });

  it('远程转发不允许 0 端口（远端无法替客户端选端口）', () => {
    expect(validateForwardRule(rule({ type: 'remote', bindPort: 0 }))).not.toBeNull();
  });

  it('本地/动态转发允许 0 端口（系统分配）', () => {
    expect(validateForwardRule(rule({ bindPort: 0 }))).toBeNull();
    expect(
      validateForwardRule(rule({ type: 'dynamic', bindPort: 0, targetHost: '', targetPort: 0 }))
    ).toBeNull();
  });

  it('拒绝非法类型', () => {
    expect(validateForwardRule(rule({ type: 'socks' as SshForwardRule['type'] }))).not.toBeNull();
  });

  it('拒绝缺失或超长的 id', () => {
    expect(validateForwardRule(rule({ id: '' }))).not.toBeNull();
    expect(validateForwardRule(rule({ id: 'x'.repeat(129) }))).not.toBeNull();
  });

  it('拒绝超长规则名', () => {
    expect(validateForwardRule(rule({ name: 'x'.repeat(65) }))).not.toBeNull();
  });

  it('拒绝越界或非整数的端口', () => {
    expect(validateForwardRule(rule({ bindPort: -1 }))).not.toBeNull();
    expect(validateForwardRule(rule({ bindPort: 65536 }))).not.toBeNull();
    expect(validateForwardRule(rule({ bindPort: 1.5 }))).not.toBeNull();
    expect(validateForwardRule(rule({ targetPort: 0 }))).not.toBeNull();
    expect(validateForwardRule(rule({ targetPort: 70000 }))).not.toBeNull();
  });

  it('本地转发要求目标地址非空', () => {
    expect(validateForwardRule(rule({ targetHost: '   ' }))).not.toBeNull();
    expect(validateForwardRule(rule({ targetHost: '' }))).not.toBeNull();
  });

  it('拒绝超长主机名', () => {
    expect(validateForwardRule(rule({ targetHost: 'x'.repeat(256) }))).not.toBeNull();
    expect(validateForwardRule(rule({ bindHost: 'x'.repeat(256) }))).not.toBeNull();
  });

  it('拒绝非对象入参', () => {
    expect(validateForwardRule(null)).not.toBeNull();
    expect(validateForwardRule('rule')).not.toBeNull();
    expect(validateForwardRule([])).not.toBeNull();
  });
});
