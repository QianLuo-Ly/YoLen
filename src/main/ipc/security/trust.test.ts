import { beforeAll, describe, expect, it, vi } from 'vitest';
import { decodeIpcErrorMessage, IpcError } from '@shared/ipcError';
import { installIpcTrustGuard } from './trust';

/**
 * trust.ts 全局包装的出桥编码单测：
 * 验证 IpcError → 信封文本、普通 Error 原样透传、同步/异步两条路径。
 * electron 以桩替代（真实 ipcMain.handle 被包装器拦截，桩登记 listener 供手动触发）。
 */

type HandleListener = (...args: unknown[]) => unknown;
const registered = new Map<string, HandleListener>();

const { ipcMainStub } = vi.hoisted(() => ({
  ipcMainStub: {
    handle: vi.fn(),
    handleOnce: vi.fn()
  }
}));

vi.mock('electron', () => ({ ipcMain: ipcMainStub }));

// dev 分支校验来源：ELECTRON_RENDERER_URL 匹配即可，避开 prod 分支的 __dirname 路径判定
const DEV_ORIGIN = 'http://localhost:5199';
const trustedEvent = {
  senderFrame: { url: `${DEV_ORIGIN}/index.html` }
} as never;
const untrustedEvent = {
  senderFrame: { url: 'http://evil.example.com/' }
} as never;

beforeAll(() => {
  process.env.ELECTRON_RENDERER_URL = DEV_ORIGIN;
  ipcMainStub.handle.mockImplementation((channel: string, listener: HandleListener) => {
    registered.set(channel, listener);
  });
  installIpcTrustGuard();
});

/** 经被包装的 ipcMain.handle 注册（桩记录的是包装后的 listener） */
function register(channel: string, listener: HandleListener): void {
  ipcMainStub.handle(channel, listener);
}

/** 对齐 Electron invoke 语义：同步返回/同步 throw 统一转 Promise 通道 */
function call(listener: HandleListener, event: unknown): Promise<unknown> {
  return Promise.resolve().then(() => listener(event));
}

/** 触发并把拒绝原因还原成 message 文本（模拟 Electron 的 Error 序列化） */
async function messageOfRejection(listener: HandleListener, event: unknown): Promise<string> {
  return call(listener, event).then(
    () => 'no-error',
    (e: Error) => e.message
  );
}

describe('IPC 守卫包装的错误码出桥编码', () => {
  it('正常返回值不受影响', async () => {
    register('t:ok', () => 42);
    const listener = registered.get('t:ok') as HandleListener;
    await expect(call(listener, trustedEvent)).resolves.toBe(42);
  });

  it('不可信来源：抛出 untrusted 信封错误，且信封可被解码还原', async () => {
    register('t:untrusted', () => 1);
    const listener = registered.get('t:untrusted') as HandleListener;
    const raw = await messageOfRejection(listener, untrustedEvent);
    expect(decodeIpcErrorMessage(raw)).toEqual({
      code: 'untrusted',
      message: 'IPC 调用来源不可信'
    });
  });

  it('同步 throw 的 IpcError → 信封编码（code 保留）', async () => {
    register('t:sync-ipc', () => {
      throw new IpcError('timeout', 'SSH 连接超时');
    });
    const listener = registered.get('t:sync-ipc') as HandleListener;
    const raw = await messageOfRejection(listener, trustedEvent);
    expect(decodeIpcErrorMessage(raw)).toEqual({ code: 'timeout', message: 'SSH 连接超时' });
  });

  it('同步 throw 的普通 Error → 原样透传（不打码）', async () => {
    register('t:sync-plain', () => {
      throw new Error('连接被拒绝');
    });
    const listener = registered.get('t:sync-plain') as HandleListener;
    await expect(call(listener, trustedEvent)).rejects.toMatchObject({ message: '连接被拒绝' });
  });

  it('Promise reject 的 IpcError → 信封编码（异步路径）', async () => {
    register('t:async-ipc', () => Promise.reject(new IpcError('busy', '已有导入进行中')));
    const listener = registered.get('t:async-ipc') as HandleListener;
    const raw = await messageOfRejection(listener, trustedEvent);
    expect(decodeIpcErrorMessage(raw)).toEqual({ code: 'busy', message: '已有导入进行中' });
  });

  it('Promise reject 的普通 Error → 原样透传（异步路径）', async () => {
    register('t:async-plain', () => Promise.reject(new Error('查询失败')));
    const listener = registered.get('t:async-plain') as HandleListener;
    await expect(call(listener, trustedEvent)).rejects.toMatchObject({ message: '查询失败' });
  });
});
