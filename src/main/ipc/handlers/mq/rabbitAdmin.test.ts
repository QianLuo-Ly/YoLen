import { describe, expect, it } from 'vitest';
import { validateBindingParams, validateDestName, validateExchangeType } from './rabbitAdmin';

describe('validateDestName（目的地名称校验）', () => {
  it('合法名称：通过', () => {
    expect(validateDestName('order.queue')).toBeNull();
    expect(validateDestName('  spaced  ')).toBeNull(); // 允许首尾空白，服务端用 trim 后值
  });

  it('空名称：拒绝（防空名误操作 vhost 根路径）', () => {
    expect(validateDestName('')).toContain('不能为空');
    expect(validateDestName('   ')).toContain('不能为空');
  });

  it('超长名称：拒绝', () => {
    expect(validateDestName('x'.repeat(256))).toContain('255');
    expect(validateDestName('x'.repeat(255))).toBeNull();
  });
});

describe('validateExchangeType（交换机类型白名单）', () => {
  it('合法类型：返回规范化值', () => {
    expect(validateExchangeType('direct')).toEqual({ type: 'direct' });
    expect(validateExchangeType('fanout')).toEqual({ type: 'fanout' });
    expect(validateExchangeType('topic')).toEqual({ type: 'topic' });
    expect(validateExchangeType('headers')).toEqual({ type: 'headers' });
  });

  it('未知类型：拒绝', () => {
    expect(validateExchangeType('x-custom')).toHaveProperty('error');
    expect(validateExchangeType('')).toHaveProperty('error');
  });
});

describe('validateBindingParams（绑定参数校验）', () => {
  it('合法参数：通过', () => {
    expect(validateBindingParams('ex', 'q', 'rk')).toBeNull();
    expect(validateBindingParams('ex', 'q', '')).toBeNull(); // 空路由键（fanout）合法
  });

  it('任一参数超长：拒绝并指明字段', () => {
    expect(validateBindingParams('x'.repeat(256), 'q', 'rk')).toContain('交换机名称');
    expect(validateBindingParams('ex', 'x'.repeat(256), 'rk')).toContain('队列名称');
    expect(validateBindingParams('ex', 'q', 'x'.repeat(256))).toContain('路由键');
  });
});
