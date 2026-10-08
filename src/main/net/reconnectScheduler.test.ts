import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BACKOFF } from './backoff';
import { createReconnector } from './reconnectScheduler';

/** 测试用的「连接句柄」：discard 会把它记进 discarded，用于断言竞态丢弃确实发生 */
interface FakeConn {
  id: number;
}

/**
 * 用假定时器驱动控制器：真实 timer 无法在同一轮里精确推进多次退避。
 * @returns 每次尝试的延迟序列（毫秒），便于断言退避曲线而不写死时间
 */
function drive() {
  const scheduled: Array<{ attempt: number; delayMs: number }> = [];
  const succeeded: FakeConn[] = [];
  const discarded: FakeConn[] = [];
  const gaveUp = vi.fn();
  const failed: number[] = [];

  let nextId = 1;
  let connectImpl: () => Promise<FakeConn> = async () => ({ id: nextId++ });
  let liveImpl = (): boolean => false;

  const controller = createReconnector<FakeConn>({
    connect: () => connectImpl(),
    hasLiveConnection: () => liveImpl(),
    discard: (handle) => discarded.push(handle),
    policy: DEFAULT_BACKOFF,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(timer),
    events: {
      scheduled: (attempt, delayMs) => scheduled.push({ attempt, delayMs }),
      succeeded: (handle) => succeeded.push(handle),
      gaveUp,
      failed: (attempt) => failed.push(attempt)
    }
  });

  return {
    controller,
    scheduled,
    succeeded,
    discarded,
    gaveUp,
    failed,
    setConnect: (impl: () => Promise<FakeConn>) => {
      connectImpl = impl;
    },
    setLive: (impl: () => boolean) => {
      liveImpl = impl;
    }
  };
}

/** 推进假定时器并让挂起的 promise 落地（两次 microtask flush 足够穿透 await 链） */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('createReconnector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('按指数退避逐次调度（2s → 4s → 8s），不再重试时静默停止', async () => {
    const t = drive();
    t.setConnect(async () => {
      throw new Error('网络不可达');
    });

    t.controller.start();
    expect(t.scheduled).toEqual([{ attempt: 1, delayMs: 2_000 }]);

    await advance(2_000);
    expect(t.scheduled).toEqual([
      { attempt: 1, delayMs: 2_000 },
      { attempt: 2, delayMs: 4_000 }
    ]);

    await advance(4_000);
    expect(t.scheduled.at(-1)).toEqual({ attempt: 3, delayMs: 8_000 });
    expect(t.failed).toEqual([1, 2]);
    expect(t.gaveUp).not.toHaveBeenCalled();
  });

  it('连续失败达到上限后放弃，且只回调一次 gaveUp', async () => {
    const t = drive();
    t.setConnect(async () => {
      throw new Error('仍然不可达');
    });

    t.controller.start();
    // 累计等待 2+4+8+16+30 = 60s
    for (const ms of [2_000, 4_000, 8_000, 16_000, 30_000]) await advance(ms);

    expect(t.controller.attempts()).toBe(5);
    expect(t.gaveUp).toHaveBeenCalledTimes(1);
    expect(t.controller.isPending()).toBe(false);

    // 放弃后不再有新的调度（再推进时间也不动）
    const before = t.scheduled.length;
    await advance(120_000);
    expect(t.scheduled.length).toBe(before);
  });

  it('退避档位会延续而不是每次归零（失败 3 次后第 4 次等 16s，而不是回到 2s）', async () => {
    const t = drive();
    t.setConnect(async () => {
      throw new Error('网络不可达');
    });

    t.controller.start();
    await advance(2_000);
    await advance(4_000);

    expect(t.scheduled).toEqual([
      { attempt: 1, delayMs: 2_000 },
      { attempt: 2, delayMs: 4_000 },
      { attempt: 3, delayMs: 8_000 }
    ]);
    // 第 3 次握手尚未落地时不应有第 4 次调度，保证「一次只排一个定时器」
    expect(t.scheduled).toHaveLength(3);
  });

  it('握手成功即回调 succeeded 且自行停止，不再续排', async () => {
    const t = drive();
    let calls = 0;
    t.setConnect(async () => ({ id: (calls += 1) }));
    t.setLive(() => false);

    t.controller.start();
    await advance(2_000);

    expect(t.succeeded).toEqual([{ id: 1 }]);
    expect(t.discarded).toEqual([]);
    expect(t.controller.isPending()).toBe(false);

    const before = t.scheduled.length;
    await advance(60_000);
    expect(t.scheduled.length).toBe(before);
  });

  it('等待期间用户已手动重连成功 → 不再发起握手', async () => {
    const t = drive();
    let connectCalls = 0;
    t.setConnect(async () => ({ id: (connectCalls += 1) }));
    t.setLive(() => true);

    t.controller.start();
    expect(t.scheduled).toEqual([{ attempt: 1, delayMs: 2_000 }]);

    await advance(2_000);
    expect(connectCalls).toBe(0);
    expect(t.succeeded).toEqual([]);
    expect(t.controller.isPending()).toBe(false);
  });

  it('握手期间已建立新连接 → 丢弃刚落地的连接，不回调 succeeded', async () => {
    const t = drive();
    let live = false;
    t.setLive(() => live);
    t.setConnect(async () => {
      // 模拟握手耗时期间用户手动连上了：晚到的成功必须被丢弃
      live = true;
      return { id: 99 };
    });

    t.controller.start();
    await advance(2_000);

    expect(t.discarded).toEqual([{ id: 99 }]);
    expect(t.succeeded).toEqual([]);
    expect(t.controller.isPending()).toBe(false);
  });

  it('等待期间取消 → 定时器不再触发，握手不发生', async () => {
    const t = drive();
    let connectCalls = 0;
    t.setConnect(async () => ({ id: (connectCalls += 1) }));

    t.controller.start();
    expect(t.controller.isPending()).toBe(true);
    t.controller.cancel();
    expect(t.controller.isPending()).toBe(false);

    await advance(120_000);
    expect(connectCalls).toBe(0);
    expect(t.succeeded).toEqual([]);
    expect(t.gaveUp).not.toHaveBeenCalled();
  });

  it('握手进行中被取消 → 落地结果被丢弃，不回调 succeeded 也不续排', async () => {
    const t = drive();
    let resolveConnect: ((conn: FakeConn) => void) | undefined;
    t.setConnect(
      () =>
        new Promise<FakeConn>((resolve) => {
          resolveConnect = resolve;
        })
    );

    t.controller.start();
    await advance(2_000); // 握手开始，挂起中
    t.controller.cancel();
    resolveConnect?.({ id: 7 });
    await advance(0);

    expect(t.discarded).toEqual([{ id: 7 }]);
    expect(t.succeeded).toEqual([]);
    const before = t.scheduled.length;
    await advance(120_000);
    expect(t.scheduled.length).toBe(before);
  });

  it('未 start 时的 cancel 是空操作，之后仍可正常 start', async () => {
    const t = drive();
    t.controller.cancel();
    expect(t.controller.isPending()).toBe(false);

    t.controller.start();
    await advance(2_000);
    expect(t.succeeded).toHaveLength(1);
  });

  it('重复 start 不会叠加定时器（幂等）', async () => {
    const t = drive();
    t.controller.start();
    t.controller.start();

    expect(t.scheduled).toEqual([{ attempt: 1, delayMs: 2_000 }]);
    await advance(2_000);
    expect(t.succeeded).toHaveLength(1);
  });
});
