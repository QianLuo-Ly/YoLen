// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshEvent } from '@shared/types';

type Handler = (event: SshEvent) => void;

/** 模拟 preload 的 onSshEvent：记录挂上的 IPC 监听，便于断言「只挂一个」 */
let ipcHandlers: Handler[] = [];
let ipcSubscriptions = 0;

function eventOf(connId: string, data = 'x'): SshEvent {
  return { connId, type: 'data', data, time: 0 };
}

function emitIpc(event: SshEvent): void {
  for (const handler of [...ipcHandlers]) handler(event);
}

beforeEach(() => {
  vi.resetModules();
  ipcHandlers = [];
  ipcSubscriptions = 0;
  (window as unknown as { yolen: unknown }).yolen = {
    onSshEvent: (listener: Handler) => {
      ipcSubscriptions += 1;
      ipcHandlers.push(listener);
      return () => {
        ipcHandlers = ipcHandlers.filter((h) => h !== listener);
      };
    }
  };
});

async function loadBus() {
  return import('./sshEventBus');
}

describe('sshEventBus（单例 IPC 监听 + connId 分发）', () => {
  it('多个订阅者只挂一个 IPC 监听', async () => {
    const { subscribeSshEvent } = await loadBus();
    const offA = subscribeSshEvent('conn-1', () => undefined);
    const offB = subscribeSshEvent('conn-1', () => undefined);
    const offC = subscribeSshEvent('conn-2', () => undefined);

    expect(ipcSubscriptions).toBe(1);
    expect(ipcHandlers).toHaveLength(1);

    offA();
    offB();
    offC();
  });

  it('事件只分发给同一 connId 的订阅者', async () => {
    const { subscribeSshEvent } = await loadBus();
    const seen1: SshEvent[] = [];
    const seen2: SshEvent[] = [];
    const off1 = subscribeSshEvent('conn-1', (e) => seen1.push(e));
    const off2 = subscribeSshEvent('conn-2', (e) => seen2.push(e));

    emitIpc(eventOf('conn-1', 'hello'));

    expect(seen1).toHaveLength(1);
    expect(seen1[0].data).toBe('hello');
    expect(seen2).toHaveLength(0);

    off1();
    off2();
  });

  it('退订后不再收到事件；最后一个退订者离开时摘除 IPC 监听', async () => {
    const { subscribeSshEvent } = await loadBus();
    const received: SshEvent[] = [];
    const off = subscribeSshEvent('conn-1', (e) => received.push(e));

    emitIpc(eventOf('conn-1'));
    expect(received).toHaveLength(1);

    off();
    emitIpc(eventOf('conn-1'));
    expect(received).toHaveLength(1);
    // 没有订阅者了：空监听不该常驻
    expect(ipcHandlers).toHaveLength(0);
  });

  it('某个订阅者抛错不影响其余订阅者', async () => {
    const { subscribeSshEvent } = await loadBus();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const received: SshEvent[] = [];

    const offBad = subscribeSshEvent('conn-1', () => {
      throw new Error('boom');
    });
    const offGood = subscribeSshEvent('conn-1', (e) => received.push(e));

    expect(() => emitIpc(eventOf('conn-1'))).not.toThrow();
    expect(received).toHaveLength(1);

    offBad();
    offGood();
    errorSpy.mockRestore();
  });

  it('重复调用同一个退订函数是幂等的', async () => {
    const { subscribeSshEvent } = await loadBus();
    const off = subscribeSshEvent('conn-1', () => undefined);
    const offOther = subscribeSshEvent('conn-1', () => undefined);

    off();
    expect(() => off()).not.toThrow();
    // 另一个订阅者还在，IPC 监听不能提前摘除
    expect(ipcHandlers).toHaveLength(1);

    offOther();
    expect(ipcHandlers).toHaveLength(0);
  });
});
