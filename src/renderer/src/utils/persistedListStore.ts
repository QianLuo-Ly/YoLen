/**
 * 职责：持久化列表 store 的公共内核——localStorage 内存缓存、persistLocal 双写、
 *       变更事件广播、后台同步完成后失效缓存并重广播。
 * 约束：readAll 返回内部缓存引用，调用方不得原地修改；写整表一律经 persist。
 * 限制：只适用于「一个列表占一个 localStorage 键」，按 id 分散的动态键不适用。
 */

import { onStoreSynced, persistLocal } from './persist';

export interface PersistedListStore<T> {
  /** 读取内部缓存（调用方需自行拷贝后再排序/过滤） */
  readAll(): T[];
  /** 写入整表：更新缓存 + 双写落盘 + 广播 changeEvent */
  persist(list: T[]): void;
}

export interface PersistedListStoreOptions<T> {
  storageKey: string;
  changeEvent: string;
  /** 把 localStorage 原始文本解析成列表；结构不合法时过滤脏条目或返回空数组 */
  parse: (raw: string) => T[];
  /** 读取时的迁移/规范化钩子，默认原样返回 */
  normalize?: (list: T[]) => T[];
}

/**
 * 创建持久化列表内核，各 store 只在其上组合自己的业务方法。
 * @param options 存储键、变更事件、解析与规范化钩子
 * @returns 读取缓存与写入整表的能力（写入含双写与广播）
 */
export function createPersistedListStore<T>(
  options: PersistedListStoreOptions<T>
): PersistedListStore<T> {
  const { storageKey, changeEvent, parse, normalize } = options;
  // 内存缓存：侧栏每次渲染都会读列表，避免反复 localStorage + JSON.parse
  let cache: T[] | null = null;

  const emit = (): void => {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(changeEvent));
  };

  const readAll = (): T[] => {
    if (cache) return cache;
    try {
      const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(storageKey);
      if (raw) {
        const list = parse(raw);
        cache = normalize ? normalize(list) : list;
        return cache;
      }
    } catch {
      // 解析失败回退空列表（不回写磁盘，保留原始数据供排查）
    }
    cache = [];
    return cache;
  };

  const persist = (list: T[]): void => {
    cache = list;
    persistLocal(storageKey, JSON.stringify(list));
    emit();
  };

  // 后台同步完成（首帧后磁盘数据恢复到 localStorage）：失效缓存并广播，
  // 保证恢复的列表立即出现在侧栏（防启动瞬间的空列表被永久缓存）
  onStoreSynced(() => {
    cache = null;
    emit();
  });

  return { readAll, persist };
}
