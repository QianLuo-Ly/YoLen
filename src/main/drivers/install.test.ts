/**
 * platformCompatible 单测：npm os/cpu 语义（install.ts 的可选依赖平台过滤）。
 * install.ts 顶层 import electron，须先 mock 再加载被测模块。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '.' },
  safeStorage: { isEncryptionAvailable: () => false }
}));

import { platformCompatible } from './install';

describe('platformCompatible（npm os/cpu 语义）', () => {
  it('缺省 / 空数组：视为全平台兼容', () => {
    expect(platformCompatible({})).toBe(true);
    expect(platformCompatible({ os: undefined, cpu: undefined })).toBe(true);
    expect(platformCompatible({ os: [], cpu: [] })).toBe(true);
  });

  it('正向白名单：命中当前平台才兼容', () => {
    expect(platformCompatible({ os: ['win32'], cpu: ['x64'] }, 'win32', 'x64')).toBe(true);
    expect(platformCompatible({ os: ['win32'], cpu: ['x64'] }, 'win32', 'arm64')).toBe(false);
    expect(platformCompatible({ os: ['linux'], cpu: ['x64'] }, 'win32', 'x64')).toBe(false);
    // 只声明了 os、cpu 缺省：os 决定结果
    expect(platformCompatible({ os: ['darwin'] }, 'win32', 'x64')).toBe(false);
    expect(platformCompatible({ os: ['win32'] }, 'win32', 'x64')).toBe(true);
  });

  it('! 取反条目：命中当前平台即不兼容（取反优先）', () => {
    expect(platformCompatible({ os: ['!win32'] }, 'win32', 'x64')).toBe(false);
    expect(platformCompatible({ os: ['!win32'] }, 'linux', 'x64')).toBe(true);
    // 混合正反条目：取反命中压过正向命中
    expect(platformCompatible({ os: ['win32', '!win32'] }, 'win32', 'x64')).toBe(false);
    // 只有取反条目且未命中：兼容
    expect(platformCompatible({ cpu: ['!arm64'] }, 'win32', 'x64')).toBe(true);
  });

  it('真实形态：@node-rs/crc32 平台包的元数据', () => {
    // win32-x64-msvc 包在 npm 上的声明形态
    expect(platformCompatible({ os: ['win32'], cpu: ['x64'] }, 'win32', 'x64')).toBe(true);
    // linux-gnu 包在本机（win32）应被过滤
    expect(platformCompatible({ os: ['linux'], cpu: ['x64'] }, 'win32', 'x64')).toBe(false);
  });
});
