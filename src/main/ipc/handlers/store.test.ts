import { describe, expect, it, vi } from 'vitest';

// store.ts 顶部 import electron（app / ipcMain），单测环境无 Electron 运行时，
// 用 stub 隔离，仅测纯逻辑（storeFileName 的文件名转义规则）
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/yolen-test' },
  ipcMain: { handle: () => undefined }
}));

import { storeFileName } from './store';

describe('storeFileName（键 → 文件名转义）', () => {
  it('普通键保留可读形式（便于人工排查存储目录）', () => {
    expect(storeFileName('db.connections')).toBe('db.connections.json');
    expect(storeFileName('db.colwidths.conn-1.orders')).toBe('db.colwidths.conn-1.orders.json');
  });

  it('路径分隔符被转义：动态键不能穿越出存储目录', () => {
    const escaped = storeFileName('db.colwidths.../../../etc/passwd');
    expect(escaped).not.toContain('/');
    expect(escaped).not.toContain('\\');
    expect(escaped).toBe('db.colwidths...%2F..%2F..%2Fetc%2Fpasswd.json');
  });

  it('Windows 非法文件名字符被转义（反斜杠 / 冒号 / 通配符）', () => {
    for (const bad of ['\\', ':', '*', '?', '"', '<', '>', '|']) {
      const escaped = storeFileName(`db.colwidths.a${bad}b`);
      expect(escaped).not.toContain(bad);
    }
  });

  it('编码单射：改一个字符必落到不同文件（否则两个键会互相覆盖）', () => {
    const a = storeFileName('db.colwidths.conn.a*b');
    const b = storeFileName('db.colwidths.conn.a%2Ab');
    const c = storeFileName('db.colwidths.conn.a-b');
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('百分号被转义，避免转义结果被二次解读', () => {
    expect(storeFileName('a%2Fb')).toBe('a%252Fb.json');
  });
});
