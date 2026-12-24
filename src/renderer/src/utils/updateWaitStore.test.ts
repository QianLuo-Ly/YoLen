import { describe, expect, it } from 'vitest';
import {
  IDLE_UPDATE_WAIT,
  applyUpdateProgress,
  isUpdateWaitVisible,
  type UpdateWaitState
} from './updateWaitStore';

const base: UpdateWaitState = {
  phase: 'preparing',
  version: '1.10.4',
  received: 0,
  total: 0,
  percent: 0
};

describe('isUpdateWaitVisible（遮罩显示时机）', () => {
  it('下载 / 校验阶段后台静默，仅安装（覆盖更新）阶段显示', () => {
    expect(isUpdateWaitVisible('idle')).toBe(false);
    expect(isUpdateWaitVisible('preparing')).toBe(false);
    expect(isUpdateWaitVisible('downloading')).toBe(false);
    expect(isUpdateWaitVisible('verifying')).toBe(false);
    expect(isUpdateWaitVisible('installing')).toBe(true);
    expect(isUpdateWaitVisible('elevating')).toBe(true);
  });
});

describe('applyUpdateProgress（更新遮罩状态机）', () => {
  it('downloading 写入进度并保留版本号', () => {
    const next = applyUpdateProgress(base, {
      status: 'downloading',
      received: 52428800,
      total: 97500000,
      percent: 53
    });
    expect(next).toEqual({
      phase: 'downloading',
      version: '1.10.4',
      received: 52428800,
      total: 97500000,
      percent: 53
    });
  });

  it('done 切到校验中（签名校验最长 15s，不能停在「下载中」）', () => {
    const downloading = { ...base, phase: 'downloading' as const, percent: 100 };
    const next = applyUpdateProgress(downloading, {
      status: 'done',
      received: 97500000,
      total: 97500000,
      percent: 100
    });
    expect(next.phase).toBe('verifying');
    expect(next.percent).toBe(100);
    expect(next.version).toBe('1.10.4');
  });

  it('installing / elevating 切换阶段', () => {
    const installing = applyUpdateProgress(base, {
      status: 'installing',
      received: 0,
      total: 0,
      percent: 100
    });
    expect(installing.phase).toBe('installing');
    const elevating = applyUpdateProgress(installing, {
      status: 'elevating',
      received: 0,
      total: 0,
      percent: 100
    });
    expect(elevating.phase).toBe('elevating');
  });

  it('error / install-error 复位为 idle（交给 toast 报错，遮罩必须收起）', () => {
    expect(
      applyUpdateProgress(
        { ...base, phase: 'downloading' },
        {
          status: 'error',
          received: 0,
          total: 0,
          percent: 0,
          error: 'x'
        }
      )
    ).toBe(IDLE_UPDATE_WAIT);
    expect(
      applyUpdateProgress(
        { ...base, phase: 'installing' },
        {
          status: 'install-error',
          received: 0,
          total: 0,
          percent: 0,
          error: 'x'
        }
      )
    ).toBe(IDLE_UPDATE_WAIT);
  });
});
