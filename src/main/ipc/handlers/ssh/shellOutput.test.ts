import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshEvent } from '@shared/types';
import {
  OUTPUT_FLUSH_MS,
  OUTPUT_MAX_PENDING,
  emitShellData,
  flushShellOutput,
  forgetShellOutput
} from './shellOutput';

/** 假发送端：只记录 send 调用，不依赖 Electron */
function makeTarget(destroyed = false) {
  const sent: SshEvent[] = [];
  return {
    sent,
    isDestroyed: () => destroyed,
    send: (_channel: string, payload: SshEvent) => {
      sent.push(payload);
    }
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('emitShellData（终端输出合并）', () => {
  it('一个窗口内的多块输出合并成一条 IPC', () => {
    const target = makeTarget();
    emitShellData(target, 'conn-1', 'a');
    emitShellData(target, 'conn-1', 'b');
    emitShellData(target, 'conn-1', 'c');

    // 窗口未到：一条都不发
    expect(target.sent).toHaveLength(0);

    vi.advanceTimersByTime(OUTPUT_FLUSH_MS);

    expect(target.sent).toHaveLength(1);
    expect(target.sent[0]).toMatchObject({ connId: 'conn-1', type: 'data', data: 'abc' });
  });

  it('不同连接的输出互不合并', () => {
    const target = makeTarget();
    emitShellData(target, 'conn-1', 'first');
    emitShellData(target, 'conn-2', 'second');

    vi.advanceTimersByTime(OUTPUT_FLUSH_MS);

    expect(target.sent).toHaveLength(2);
    expect(target.sent.map((e) => e.connId).sort()).toEqual(['conn-1', 'conn-2']);
  });

  it('超过待发上限时立即冲刷，不等窗口（防缓冲无界增长）', () => {
    const target = makeTarget();
    emitShellData(target, 'conn-1', 'x'.repeat(OUTPUT_MAX_PENDING));

    expect(target.sent).toHaveLength(1);
    expect(target.sent[0].data).toHaveLength(OUTPUT_MAX_PENDING);
    // 冲刷后没有残留定时器再发一次
    vi.advanceTimersByTime(OUTPUT_FLUSH_MS);
    expect(target.sent).toHaveLength(1);
  });

  it('flushShellOutput 提前冲刷：close/error 前保证尾部输出先到', () => {
    const target = makeTarget();
    emitShellData(target, 'conn-1', 'tail');
    flushShellOutput('conn-1');

    expect(target.sent).toHaveLength(1);
    expect(target.sent[0].data).toBe('tail');
  });

  it('forgetShellOutput 先冲刷再丢弃：连接销毁时尾部输出不悬空', () => {
    const target = makeTarget();
    emitShellData(target, 'conn-1', 'last words');
    forgetShellOutput('conn-1');

    expect(target.sent).toHaveLength(1);
    expect(target.sent[0].data).toBe('last words');

    // 状态已清理：同 id 的新数据从空缓冲重新开始
    emitShellData(target, 'conn-1', 'next');
    vi.advanceTimersByTime(OUTPUT_FLUSH_MS);
    expect(target.sent).toHaveLength(2);
    expect(target.sent[1].data).toBe('next');
  });

  it('目标窗口已销毁：丢弃输出，不调用 send', () => {
    const target = makeTarget(true);
    emitShellData(target, 'conn-1', 'lost');
    vi.advanceTimersByTime(OUTPUT_FLUSH_MS);

    expect(target.sent).toHaveLength(0);
  });

  it('空字符串不建立缓冲', () => {
    const target = makeTarget();
    emitShellData(target, 'conn-1', '');
    vi.advanceTimersByTime(OUTPUT_FLUSH_MS);

    expect(target.sent).toHaveLength(0);
  });
});
