/**
 * 敏感数据加密存储层：
 * localStorage 中保存 safeStorage 密文（enc:v1: 前缀），磁盘静态数据不可直接读取；
 * 内存缓存保证同步读性能。启动时 initSecureStore() 预解密 + 迁移旧明文。
 * 写入时同步更新缓存、异步加密落盘，同时双写到主进程 userData 文件（密文）。
 */

/** 密文前缀（必须与主进程 handlers/db.ts 的 ENC_PREFIX 'enc:' 一致，否则解密链路失效） */
const PREFIX = 'enc:';

/** 需要加密存储的敏感 key（localStorage key → 主进程文件 key） */
const SECURE_KEYS: [string, string][] = [
  ['yolen.api.requests', 'api.requests'],
  ['yolen.api.history', 'api.history'],
  ['yolen.api.environments', 'api.environments'],
  // 旧版单环境数据（迁移源，一并加密处理）
  ['yolen.api.env', 'api.env']
];

/** 解密后缓存（key → 明文 JSON 字符串） */
const cache = new Map<string, string>();

let initPromise: Promise<void> | null = null;

/**
 * 启动时（syncAllFromDisk 之后）调用：预解密全部密文到缓存；
 * 旧明文数据自动加密写回（迁移）。
 */
export function initSecureStore(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const tasks: Promise<void>[] = [];
    for (const [key, fileKey] of SECURE_KEYS) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      if (raw.startsWith(PREFIX)) {
        // 密文 → 解密入缓存（解密失败时返回原值，不缓存以免脏数据污染）
        tasks.push(
          window.yolen
            .decryptSecret(raw)
            .then((plain) => {
              // 解密失败时主进程原样返回；仅缓存成功解密的明文
              if (plain !== raw) {
                cache.set(key, plain);
              }
            })
            .catch(() => undefined)
        );
      } else {
        // 旧明文 → 入缓存 + 加密写回（迁移）
        cache.set(key, raw);
        tasks.push(
          window.yolen
            .encryptSecret(raw)
            .then((cipher) => {
              localStorage.setItem(key, cipher);
              void window.yolen?.saveStore?.(fileKey, cipher);
            })
            .catch(() => undefined)
        );
      }
    }
    await Promise.all(tasks);
  })();
  return initPromise;
}

/** 同步读取（缓存优先；未解密完成时密文返回 null，兼容启动瞬间） */
export function secureGet(key: string): string | null {
  if (cache.has(key)) return cache.get(key) as string;
  const raw = localStorage.getItem(key);
  if (raw === null || raw === '') return null;
  // 未就绪且是密文：无法同步解密（正常流程 init 先于渲染完成）
  if (raw.startsWith(PREFIX)) return null;
  return raw;
}

/** 同步写入（更新缓存 + 异步加密落盘 + 双写到主进程文件） */
export function secureSet(key: string, value: string): void {
  cache.set(key, value);
  const fileKey = SECURE_KEYS.find(([k]) => k === key)?.[1];
  void window.yolen
    .encryptSecret(value)
    .then((cipher) => {
      localStorage.setItem(key, cipher);
      if (fileKey) void window.yolen?.saveStore?.(fileKey, cipher);
    })
    .catch(() => {
      // 加密不可用（无系统安全存储）：回退明文，不阻断功能
      localStorage.setItem(key, value);
      if (fileKey) void window.yolen?.saveStore?.(fileKey, value);
    });
}

/** 同步删除（清缓存 + 删 localStorage + 主进程文件置 null 防恢复旧数据） */
export function secureRemove(key: string): void {
  cache.delete(key);
  localStorage.removeItem(key);
  const fileKey = SECURE_KEYS.find(([k]) => k === key)?.[1];
  if (fileKey) void window.yolen?.saveStore?.(fileKey, null);
}
