import { createPersistedListStore } from './persistedListStore';

/**
 * 连接型 store 工厂：收敛 db/mq/ssh 三份高度雷同的「连接配置持久化」实现
 * （readAll / persist / load / upsert / delete / subscribe / 当前连接状态）。
 * 各模块只提供 storageKey / 事件名 / 可选的读取规范化钩子，保持对外 API 一致。
 */
export interface ConnectionStore<T extends { id: string }> {
  loadAll(): T[];
  loadById(id: string): T | undefined;
  save(config: T): void;
  remove(id: string): void;
  subscribeChanges(listener: () => void): () => void;
  getCurrentId(): string | null;
  setCurrentId(id: string | null): void;
  subscribeState(listener: () => void): () => void;
  /** 生成新连接 id（模块前缀 + uuid，统一下划线分隔） */
  createId(prefix: string): string;
}

interface CreateConnectionStoreOptions<T extends { id: string }> {
  storageKey: string;
  changeEvent: string;
  stateEvent: string;
  /** 读取时的迁移/规范化钩子（如旧版字段升级），默认原样返回 */
  normalize?: (list: T[]) => T[];
  /** 删除时的附加清理钩子（如树缓存、联动事件） */
  onDeleted?: (id: string) => void;
}

/** 创建连接配置 store（模块级单例使用） */
export function createConnectionStore<T extends { id: string }>(
  options: CreateConnectionStoreOptions<T>
): ConnectionStore<T> {
  const { storageKey, changeEvent, stateEvent, normalize, onDeleted } = options;

  let currentId: string | null = null;
  const { readAll, persist } = createPersistedListStore<T>({
    storageKey,
    changeEvent,
    parse: (raw) => JSON.parse(raw) as T[],
    normalize
  });

  /** 返回拷贝：调用方排序/过滤不会污染内部缓存（曾出现过缓存数组被原地修改的坑） */
  const loadAll = (): T[] => [...readAll()];

  const loadById = (id: string): T | undefined => readAll().find((c) => c.id === id);

  const save = (config: T): void => {
    const configs = readAll();
    const index = configs.findIndex((c) => c.id === config.id);
    if (index >= 0) {
      configs[index] = config;
    } else {
      configs.push(config);
    }
    persist(configs);
  };

  const remove = (id: string): void => {
    persist(readAll().filter((c) => c.id !== id));
    if (currentId === id) setCurrentId(null);
    onDeleted?.(id);
  };

  const subscribeChanges = (listener: () => void): (() => void) => {
    window.addEventListener(changeEvent, listener);
    return () => window.removeEventListener(changeEvent, listener);
  };

  const getCurrentId = (): string | null => currentId;

  const setCurrentId = (id: string | null): void => {
    currentId = id;
    window.dispatchEvent(new CustomEvent(stateEvent));
  };

  const subscribeState = (listener: () => void): (() => void) => {
    window.addEventListener(stateEvent, listener);
    return () => window.removeEventListener(stateEvent, listener);
  };

  const createId = (prefix: string): string =>
    `${prefix}_${crypto.randomUUID?.() ?? String(Date.now())}`;

  return {
    loadAll,
    loadById,
    save,
    remove,
    subscribeChanges,
    getCurrentId,
    setCurrentId,
    subscribeState,
    createId
  };
}

/**
 * 从侧栏选中条目解析所属连接（连接节点自身，或 db/table/queue 子节点第二段的 connId）。
 * db/mq/ssh 三模块共用；terminal 侧栏无此需求时可省略。
 */
export function resolveSelectedConnection<T extends { id: string }>(
  selectedId: string | null,
  loadById: (id: string) => T | undefined
): T | undefined {
  if (!selectedId) return undefined;
  const connId = loadById(selectedId) ? selectedId : (selectedId.split('|')[1] ?? null);
  return connId ? loadById(connId) : undefined;
}
