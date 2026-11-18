import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Cookie jar 持久化层集成测试（值加密 round-trip）。
 * 解析/匹配等纯函数在 apiCookies.test.ts；此处用真实 fs + 桩 safeStorage 验证：
 * 落盘值是密文（磁盘上读不到明文）、读回能还原、安全存储不可用时明文降级可读回。
 */

// 路径在 beforeAll 才确定（mkdtemp 需要 node:fs，mock 工厂提升阶段拿不到），用可变引用桥接
const ref = vi.hoisted(() => ({ dir: '', available: true, encryptThrows: false }));

vi.mock('electron', () => ({
  app: { getPath: () => ref.dir },
  ipcMain: { handle: () => undefined },
  safeStorage: {
    isEncryptionAvailable: () => ref.available,
    encryptString: (plain: string) => {
      if (ref.encryptThrows) throw new Error('encrypt failed');
      return Buffer.from(Buffer.from(plain, 'utf8').toString('base64'));
    },
    decryptString: (cipher: Buffer) => {
      // 真 safeStorage 对非法密文抛错；桩按同语义：非 base64 文本直接抛
      const text = cipher.toString('utf8');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error('decrypt failed');
      return Buffer.from(text, 'base64').toString('utf8');
    }
  }
}));

import { loadCookieStore, saveCookieStore, type StoredCookie } from './apiCookies';

function cookie(value: string): StoredCookie {
  return {
    domain: 'api.example.com',
    path: '/',
    name: 'session',
    value,
    secure: true,
    httpOnly: false,
    hostOnly: true,
    expires: Date.now() + 86_400_000,
    created: Date.now()
  };
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yolen-cookie-store-'));
  ref.dir = dir;
  ref.available = true;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('cookie store 持久化加密', () => {
  it('落盘为密文：文件内容读不到明文值，读回还原一致', async () => {
    const secret = 'session-token-abcdef0123456789';
    await saveCookieStore([cookie(secret)]);

    const onDisk = readFileSync(join(dir, 'api-cookies.json'), 'utf-8');
    expect(onDisk).not.toContain(secret);
    expect(onDisk).toContain('"version":2');

    const loaded = await loadCookieStore();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].value).toBe(secret);
  });

  it('安全存储不可用：明文降级落盘（可读回），读回值一致', async () => {
    ref.available = false;
    const secret = 'plain-fallback-token';
    await saveCookieStore([cookie(secret)]);

    const onDisk = readFileSync(join(dir, 'api-cookies.json'), 'utf-8');
    expect(onDisk).toContain(secret);

    const loaded = await loadCookieStore();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].value).toBe(secret);
  });

  it('写入中途失败时不残留 .tmp 文件（与 store.ts writeKey 同一约定）', async () => {
    ref.available = true;
    ref.encryptThrows = true;
    try {
      await expect(saveCookieStore([cookie('token')])).rejects.toThrow('encrypt failed');
    } finally {
      ref.encryptThrows = false;
    }
    // 失败发生在 writeFile 实参求值（protectValue 抛错），tmp 已 open；必须被 catch 清掉
    const leftovers = readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('密文解不开（系统密钥变更）：丢弃该条而不是把密文当值用', async () => {
    ref.available = true;
    // 先按正常密文落盘，再手工把文件改成无法解密的 enc: 内容
    await saveCookieStore([cookie('ok-value')]);
    const file = join(dir, 'api-cookies.json');
    const broken = JSON.stringify({
      version: 2,
      cookies: [{ ...cookie('ignored'), value: 'enc:!!!not-base64!!!' }]
    });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, broken, 'utf-8');

    const loaded = await loadCookieStore();
    expect(loaded).toHaveLength(0);
  });
});
