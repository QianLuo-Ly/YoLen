import { describe, expect, it } from 'vitest';
import type { SshForwardRule, SshForwardStatus } from '@shared/types';
import {
  blankForm,
  formatMapping,
  isForwardRule,
  mergeRules,
  parseForm,
  validateForwardInput,
  type ForwardFormState
} from './forwardRules';

/** 合法表单（local 转发） */
const form = (partial: Partial<ForwardFormState> = {}): ForwardFormState => ({
  name: '本地 MySQL',
  type: 'local',
  bindHost: '127.0.0.1',
  bindPort: '13306',
  targetHost: '10.0.0.5',
  targetPort: '3306',
  ...partial
});

const rule = (partial: Partial<SshForwardRule> = {}): SshForwardRule => ({
  id: 'fwd_1',
  name: '规则',
  type: 'local',
  bindHost: '127.0.0.1',
  bindPort: 13306,
  targetHost: '10.0.0.5',
  targetPort: 3306,
  ...partial
});

describe('parseForm', () => {
  it('端口字符串解析为数值；空串为 NaN（保留「未填」语义）', () => {
    expect(parseForm(form()).bindPort).toBe(13306);
    expect(parseForm(form({ bindPort: '' })).bindPort).toBeNaN();
    expect(parseForm(form({ bindPort: '  ' })).bindPort).toBeNaN();
    expect(parseForm(form({ bindPort: 'abc' })).bindPort).toBeNaN();
  });

  it('其余字段原样透传（含类型）', () => {
    const parsed = parseForm(form({ type: 'remote', name: '  x  ' }));
    expect(parsed.type).toBe('remote');
    // 名称不在这里 trim：校验函数自己按 trim 后的值判断，展示仍用用户输入
    expect(parsed.name).toBe('  x  ');
  });
});

describe('validateForwardInput', () => {
  it('合法 local 转发通过', () => {
    expect(validateForwardInput(parseForm(form()))).toBeNull();
  });

  it('规则名与地址的长度/非空约束', () => {
    expect(validateForwardInput(parseForm(form({ name: '   ' })))).toBe('请填写规则名');
    expect(validateForwardInput(parseForm(form({ name: 'x'.repeat(65) })))).toContain('64');
    expect(validateForwardInput(parseForm(form({ bindHost: 'h'.repeat(256) })))).toContain(
      '监听地址'
    );
  });

  it('监听端口须为 0-65535 整数；remote 不允许 0（由系统分配会让对端无从连接）', () => {
    expect(validateForwardInput(parseForm(form({ bindPort: '' })))).toContain('监听端口');
    expect(validateForwardInput(parseForm(form({ bindPort: '65536' })))).toContain('监听端口');
    expect(validateForwardInput(parseForm(form({ bindPort: '0', type: 'remote' })))).toBe(
      '远程转发必须指定监听端口'
    );
    expect(validateForwardInput(parseForm(form({ bindPort: '0', type: 'local' })))).toBeNull();
  });

  it('dynamic（SOCKS5）不要求目标地址与端口', () => {
    expect(
      validateForwardInput(parseForm(form({ type: 'dynamic', targetHost: '', targetPort: '0' })))
    ).toBeNull();
  });

  it('local / remote 必须给出有效的目标地址与端口', () => {
    expect(validateForwardInput(parseForm(form({ targetHost: ' ' })))).toBe('目标地址不能为空');
    expect(validateForwardInput(parseForm(form({ targetHost: 'h'.repeat(256) })))).toContain(
      '目标地址不得超过'
    );
    expect(validateForwardInput(parseForm(form({ targetPort: '0' })))).toContain('目标端口');
    expect(validateForwardInput(parseForm(form({ targetPort: '' })))).toContain('目标端口');
  });
});

describe('isForwardRule', () => {
  it('合法规则通过；缺字段 / 类型不符拒绝', () => {
    expect(isForwardRule(rule())).toBe(true);
    expect(isForwardRule({ ...rule(), id: '' })).toBe(false);
    expect(isForwardRule({ ...rule(), type: 'socks' })).toBe(false);
    expect(isForwardRule({ ...rule(), bindPort: '13306' })).toBe(false);
    expect(isForwardRule(null)).toBe(false);
    expect(isForwardRule([])).toBe(false);
  });
});

describe('mergeRules', () => {
  it('活跃规则按 id 追加在已保存规则之后，同 id 不重复', () => {
    const persisted = [rule({ id: 'a' }), rule({ id: 'b' })];
    const statuses = [
      { rule: rule({ id: 'b' }), state: 'active' },
      { rule: rule({ id: 'c' }), state: 'active' }
    ] as unknown as SshForwardStatus[];
    expect(mergeRules(persisted, statuses).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('没有活跃转发时原样返回已保存规则', () => {
    const persisted = [rule({ id: 'a' })];
    expect(mergeRules(persisted, []).map((r) => r.id)).toEqual(['a']);
  });
});

describe('formatMapping', () => {
  it('bindPort 为 0 时展示「自动分配」，bindPort 为空时回退 127.0.0.1', () => {
    expect(formatMapping(rule({ bindPort: 0, bindHost: '' }))).toBe(
      '127.0.0.1:自动分配 → 10.0.0.5:3306'
    );
  });

  it('有活跃状态时以真实监听端口为准（绝不显示 0）', () => {
    const status = { rule: rule({ bindPort: 0 }), boundPort: 49213 } as unknown as SshForwardStatus;
    expect(formatMapping(rule({ bindPort: 0 }), status)).toContain(':49213');
  });

  it('dynamic 展示为 SOCKS5，不带目标地址', () => {
    expect(formatMapping(rule({ type: 'dynamic', bindPort: 1080 }))).toBe('SOCKS5 127.0.0.1:1080');
  });
});

describe('blankForm', () => {
  it('默认 local + 回环监听 + 端口空（强制用户显式填写）', () => {
    expect(blankForm()).toEqual({
      name: '',
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: '',
      targetHost: '',
      targetPort: ''
    });
  });
});
