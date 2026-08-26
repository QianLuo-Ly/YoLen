import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getTreeCache,
  isTreeCacheFresh,
  saveTreeCache,
  TREE_CACHE_TTL_MS,
  type DbTreeCache
} from './store';

describe('树缓存 TTL（isTreeCacheFresh）', () => {
  it('有效期内为新鲜，超期为过期，无缓存为过期', () => {
    const fresh: DbTreeCache = { databases: ['db'], tables: {}, cachedAt: Date.now() };
    const stale: DbTreeCache = {
      databases: ['db'],
      tables: {},
      cachedAt: Date.now() - TREE_CACHE_TTL_MS - 1000
    };
    expect(isTreeCacheFresh(fresh)).toBe(true);
    expect(isTreeCacheFresh(stale)).toBe(false);
    expect(isTreeCacheFresh(null)).toBe(false);
  });
});

describe('树缓存内存缓存（避免重复 localStorage 解析）', () => {
  const getItem = vi.fn();
  const setItem = vi.fn();
  const saveStore = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    // mockClear 只清调用记录、保留 mockResolvedValue 实现（mockReset 会清实现导致返回 undefined）
    getItem.mockClear();
    setItem.mockClear();
    saveStore.mockClear();
    vi.stubGlobal('localStorage', {
      getItem,
      setItem,
      removeItem: vi.fn(),
      clear: vi.fn(),
      key: vi.fn(),
      length: 0
    });
    vi.stubGlobal('window', { yolen: { saveStore } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('首次读取解析一次 localStorage，重复读取与保存后均内存命中', () => {
    // 首次读取：解析一次
    getItem.mockReturnValue(
      JSON.stringify({ c1: { databases: ['db'], tables: {}, cachedAt: Date.now() } })
    );
    expect(getTreeCache('c1')?.databases).toEqual(['db']);
    expect(getItem).toHaveBeenCalledTimes(1);
    // 重复读取：内存命中，不再解析
    expect(getTreeCache('c1')?.databases).toEqual(['db']);
    expect(getItem).toHaveBeenCalledTimes(1);
    // 保存后：内存同步 + 双写落盘（localStorage + 主进程文件）
    saveTreeCache('c1', ['db2'], {});
    expect(getTreeCache('c1')?.databases).toEqual(['db2']);
    expect(getItem).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(saveStore).toHaveBeenCalledTimes(1);
  });
});
