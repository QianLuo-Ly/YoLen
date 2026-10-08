import { describe, expect, it } from 'vitest';
import { DEFAULT_BACKOFF, backoffDelay, shouldRetry, totalWaitMs } from './backoff';

describe('backoffDelay', () => {
  it('按倍率指数增长并封顶（2s → 4s → 8s → 16s → 30s）', () => {
    expect(backoffDelay(DEFAULT_BACKOFF, 1)).toBe(2_000);
    expect(backoffDelay(DEFAULT_BACKOFF, 2)).toBe(4_000);
    expect(backoffDelay(DEFAULT_BACKOFF, 3)).toBe(8_000);
    expect(backoffDelay(DEFAULT_BACKOFF, 4)).toBe(16_000);
    // 第 5 次原值为 32s，被 cap 压回 30s
    expect(backoffDelay(DEFAULT_BACKOFF, 5)).toBe(30_000);
    expect(backoffDelay(DEFAULT_BACKOFF, 50)).toBe(30_000);
  });

  it('非法次数按第 1 次处理（0 / 负数 / NaN / Infinity），不退化为忙等', () => {
    for (const attempt of [0, -1, -99, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(backoffDelay(DEFAULT_BACKOFF, attempt)).toBe(2_000);
    }
  });

  it('小数次数向下取整（调用方不应传入，但不得产生非整数延迟）', () => {
    expect(backoffDelay(DEFAULT_BACKOFF, 2.9)).toBe(4_000);
  });

  it('极大次数不返回 Infinity（幂运算溢出必须回落到 cap）', () => {
    const delay = backoffDelay(DEFAULT_BACKOFF, Number.MAX_SAFE_INTEGER);
    expect(Number.isFinite(delay)).toBe(true);
    expect(delay).toBe(30_000);
  });

  it('倍率 <=1 视为不退避（延迟恒为 baseMs，至少不会「越试越快」）', () => {
    const flat = { baseMs: 1_000, factor: 0.5, capMs: 30_000, maxAttempts: 5 };
    expect(backoffDelay(flat, 1)).toBe(1_000);
    expect(backoffDelay(flat, 4)).toBe(1_000);
  });

  it('cap 小于 base 时收敛为 base，不会出现「上限低于首次延迟」的矛盾配置', () => {
    const broken = { baseMs: 5_000, factor: 2, capMs: 1_000, maxAttempts: 3 };
    expect(backoffDelay(broken, 5)).toBe(5_000);
  });
});

describe('shouldRetry', () => {
  it('1..maxAttempts 允许重试，超出即放弃', () => {
    expect(shouldRetry(DEFAULT_BACKOFF, 1)).toBe(true);
    expect(shouldRetry(DEFAULT_BACKOFF, 5)).toBe(true);
    expect(shouldRetry(DEFAULT_BACKOFF, 6)).toBe(false);
    expect(shouldRetry(DEFAULT_BACKOFF, 100)).toBe(false);
  });

  it('非法次数不重试（0 / 负数 / NaN / Infinity）', () => {
    for (const attempt of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(shouldRetry(DEFAULT_BACKOFF, attempt)).toBe(false);
    }
  });
});

describe('totalWaitMs', () => {
  it('等于放弃前各次等待之和（2+4+8+16+30 = 60s），供提示文案使用', () => {
    expect(totalWaitMs(DEFAULT_BACKOFF)).toBe(60_000);
  });

  it('上限为 1 时只计一次等待', () => {
    expect(totalWaitMs({ baseMs: 2_000, factor: 2, capMs: 30_000, maxAttempts: 1 })).toBe(2_000);
  });
});

describe('DEFAULT_BACKOFF', () => {
  it('与 AGENTS.md §5.4 约定的口径一致', () => {
    expect(DEFAULT_BACKOFF.baseMs).toBe(2_000);
    expect(DEFAULT_BACKOFF.capMs).toBe(30_000);
    expect(DEFAULT_BACKOFF.maxAttempts).toBe(5);
  });
});
