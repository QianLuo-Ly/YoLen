import { describe, expect, it } from 'vitest';
import { clampIndex, stepIndex } from './listNav';

describe('clampIndex', () => {
  it('空列表无有效下标', () => {
    expect(clampIndex(0, 0)).toBe(-1);
    expect(clampIndex(5, 0)).toBe(-1);
    expect(clampIndex(-3, -1)).toBe(-1);
  });

  it('区间内原样返回', () => {
    expect(clampIndex(0, 12)).toBe(0);
    expect(clampIndex(7, 12)).toBe(7);
    expect(clampIndex(11, 12)).toBe(11);
  });

  it('越界收敛到两端', () => {
    expect(clampIndex(-1, 12)).toBe(0);
    expect(clampIndex(12, 12)).toBe(11);
    expect(clampIndex(999, 12)).toBe(11);
  });

  it('小数截断、非法值归零', () => {
    expect(clampIndex(3.8, 12)).toBe(3);
    expect(clampIndex(Number.NaN, 12)).toBe(0);
    expect(clampIndex(Number.POSITIVE_INFINITY, 12)).toBe(0);
  });
});

describe('stepIndex', () => {
  it('常规前进与后退', () => {
    expect(stepIndex(0, 1, 12)).toBe(1);
    expect(stepIndex(5, -1, 12)).toBe(4);
  });

  it('两端环形回绕', () => {
    expect(stepIndex(11, 1, 12)).toBe(0);
    expect(stepIndex(0, -1, 12)).toBe(11);
  });

  it('单元素列表始终停在 0', () => {
    expect(stepIndex(0, 1, 1)).toBe(0);
    expect(stepIndex(0, -1, 1)).toBe(0);
  });

  it('空列表返回 0（不产生空引用下标）', () => {
    expect(stepIndex(3, 1, 0)).toBe(0);
    expect(stepIndex(3, -1, 0)).toBe(0);
  });

  it('从越界下标出发先收敛再推进', () => {
    // 99 → 收敛到末位 11 → 前进回绕到 0；-99 → 收敛到首位 0 → 后退回绕到 11
    expect(stepIndex(99, 1, 12)).toBe(0);
    expect(stepIndex(-99, -1, 12)).toBe(11);
  });

  it('跨多步一次性推进', () => {
    expect(stepIndex(1, 5, 12)).toBe(6);
    expect(stepIndex(1, -5, 12)).toBe(8);
    expect(stepIndex(1, 12, 12)).toBe(1);
  });

  it('连续应用等价于累加（连续按键必须每步都移动）', () => {
    // 这正是「按住方向键只有第一下生效」缺陷的回归用例：
    // 调用方须把结果作为 setState(prev => stepIndex(prev, ...)) 的 updater，
    // 逐次应用到不断更新的 prev 上，而不是反复引用同一个陈旧下标。
    let index = 0;
    for (let i = 0; i < 8; i++) index = stepIndex(index, 1, 12);
    expect(index).toBe(8);

    // 反例：若每步都从同一个陈旧值出发，10 次按键只前进 1 格
    const stale = 0;
    let bogus = stale;
    for (let i = 0; i < 10; i++) bogus = stepIndex(stale, 1, 12);
    expect(bogus).toBe(1);
  });
});
