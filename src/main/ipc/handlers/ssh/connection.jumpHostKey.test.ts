import { describe, expect, it, vi } from 'vitest';

/**
 * 跳板机指纹落盘回归：连接经跳板机时，跳板机与目标都首次信任（known_hosts 为空），
 * 两者的指纹都必须落盘。此前 HostKeyCheck.pending 是单槽位，目标指纹覆盖跳板机，
 * 导致跳板机指纹永不记录、每次连接都按首次信任，中间人冒充跳板机无法被检出。
 *
 * mock 策略：假 ssh2 Client 在 connect(config) 里直接调用真实的 config.hostVerifier
 * 模拟一次公钥握手，再触发 ready。connectClient 会先后 new 两个 Client（jump、target），
 * 于是 verifier 被各调用一次；断言 rememberHostKey 收到两条不同 host 的记录。
 */

const ref = vi.hoisted(() => ({
  remembered: [] as { host: string; port: number; fingerprint: string }[],
  connectCount: 0
}));

vi.mock('../../../lazyRequire', () => ({
  lazyRequire: () => ({
    Client: class {
      private handlers: Record<string, (...a: unknown[]) => void> = {};
      connect(config: { host: string; hostVerifier?: (key: Buffer) => boolean }) {
        ref.connectCount += 1;
        // 真实 hostVerifier：用连接目标 host 派生不同公钥，确保两条指纹不同
        const key = Buffer.from(`${config.host}-pubkey-material`);
        config.hostVerifier?.(key);
        setImmediate(() => this.handlers['ready']?.());
      }
      forwardOut(
        _a: unknown,
        _b: unknown,
        _c: unknown,
        _d: unknown,
        cb: (e: null, s: unknown) => void
      ) {
        cb(null, {});
      }
      on(event: string, fn: (...a: unknown[]) => void) {
        this.handlers[event] = fn;
        return this;
      }
      once(event: string, fn: (...a: unknown[]) => void) {
        return this.on(event, fn);
      }
      end() {}
    }
  })
}));

vi.mock('../secret', () => ({ resolveSecret: (v: string) => v }));
vi.mock('./runtime', () => ({
  withTimeout: (fn: (notify: () => void) => unknown) => fn(() => {}),
  notifyActivity: () => {}
}));
vi.mock('./knownHosts', () => ({
  loadKnownHosts: async () => ({}),
  rememberHostKey: async (host: string, port: number, fingerprint: string) => {
    ref.remembered.push({ host, port, fingerprint });
  }
}));

import { connectClient } from './connection';

describe('connectClient 跳板机指纹落盘', () => {
  it('跳板机与目标都首次信任时，两条指纹都落盘（不被目标覆盖）', async () => {
    ref.remembered.length = 0;
    ref.connectCount = 0;
    await connectClient({
      id: 'x',
      name: 'x',
      host: 'target.example.com',
      port: 22,
      user: 'u',
      authType: 'password',
      password: 'p',
      databases: [],
      jump: {
        host: 'jump.example.com',
        port: 22,
        user: 'j',
        authType: 'password',
        password: 'p'
      }
    } as never);

    expect(ref.connectCount).toBe(2); // jump + target 两次握手
    expect(ref.remembered.map((r) => r.host).sort()).toEqual([
      'jump.example.com',
      'target.example.com'
    ]);
  });
});
