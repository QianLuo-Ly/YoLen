import { ENC_PREFIX } from '@shared/utils';
import { showToast } from './toast';

/**
 * 敏感数据加密存储层：
 * localStorage 中保存 safeStorage 密文（enc: 前缀，常量见 shared/utils.ts），磁盘静态数据不可直接读取；
 * 内存缓存保证同步读性能。启动时 initSecureStore() 预解密 + 迁移旧明文。
 * 写入时同步更新缓存、异步加密落盘，同时双写到主进程 userData 文件（密文）。
 * 安全底线：加密不可用时**不再静默明文回退**——落盘明文的同时给出一会话一次的明确告警
 * （连接表单另有 EncryptionWarning 提示，见 components/ui/EncryptionWarning）。
 */

/** 需要加密存储的敏感 key（localStorage key → 主进程文件 key） */
const SECURE_KEYS: [string, string][] = [
  ['yolen.api.requests', 'api.requests'],
  ['yolen.api.history', 'api.history'],
  ['yolen.api.environments', 'api.environments'],
  // 旧版单环境数据（迁移源，一并加密处理）
  ['yolen.api.env', 'api.env']
];

/** 敏感数据对应的主进程文件 key：磁盘写入由本模块独占（只写密文），通用双写不得碰这些键 */
export const SECURE_FILE_KEYS: ReadonlySet<string> = new Set(
  SECURE_KEYS.map(([, fileKey]) => fileKey)
);

/** 解密后缓存（key → 明文 JSON 字符串） */
const cache = new Map<string, string>();

/** 预解密是否已完成（initSecureStore 完成后置 true；api store 读取前校验，防空列表被永久缓存） */
let ready = false;

/** 敏感数据解密是否已完成（未完成时 secureGet 对密文返回 null） */
export function isSecureReady(): boolean {
  return ready;
}

/** 明文回退告警去重：同一会话只提示一次，避免每次写入刷 toast */
let plaintextWarned = false;

function warnPlaintextFallback(): void {
  if (plaintextWarned) return;
  plaintextWarned = true;
  showToast('系统安全存储不可用，敏感数据将以明文保存在本地', 'error');
}

let initPromise: Promise<void> | null = null;

/**
 * 首帧后后台调用（syncRestFromDisk 之后）：预解密全部密文到缓存；
 * 旧明文数据自动加密写回（迁移）。完成后由 main.tsx 广播 STORE_SYNCED_EVENT。
 */
export function initSecureStore(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const tasks: Promise<void>[] = [];
    for (const [key, fileKey] of SECURE_KEYS) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      if (raw.startsWith(ENC_PREFIX)) {
        // 密文 → 解密入缓存（解密失败时返回原值，不缓存以免脏数据污染）
        tasks.push(
          window.yolen
            .decryptSecret(key, raw)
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
              // 双写失败不阻断（主进程可能因大小限制等拒绝）
              void window.yolen?.saveStore?.(fileKey, cipher).catch(() => undefined);
            })
            .catch(() => undefined)
        );
      }
    }
    await Promise.all(tasks);
    ready = true;
  })();
  return initPromise;
}

/** 同步读取（缓存优先；未解密完成时密文返回 null，兼容启动瞬间） */
export function secureGet(key: string): string | null {
  if (cache.has(key)) return cache.get(key) as string;
  const raw = localStorage.getItem(key);
  if (raw === null || raw === '') return null;
  // 未就绪且是密文：无法同步解密（正常流程 init 先于渲染完成）
  if (raw.startsWith(ENC_PREFIX)) return null;
  return raw;
}

/** 同步写入（更新缓存 + 异步加密落盘 + 双写到主进程文件） */
export function secureSet(key: string, value: string): void {
  cache.set(key, value);
  const fileKey = SECURE_KEYS.find(([k]) => k === key)?.[1];
  void window.yolen
    .encryptSecret(value)
    .then((cipher) => {
      // 写回前校验：期间该 key 可能已被 secureRemove 删除或被新值覆盖，
      // 若已变更则跳过落盘，避免删除的数据被异步写回「复活」
      if (cache.get(key) !== value) return;
      // 加密不可用（无系统安全存储）时主进程原样返回明文：落盘前给出一会话一次的明确告警
      if (cipher === value && value !== '') warnPlaintextFallback();
      try {
        localStorage.setItem(key, cipher);
      } catch {
        // 配额超限（如超大 body）：缓存与会话内仍可用，落盘失败不再进入回退分支二次抛错
        console.warn(`[secureStore] 写入 ${key} 超出 localStorage 配额，本次仅保留在内存`);
        return;
      }
      if (fileKey) void window.yolen?.saveStore?.(fileKey, cipher).catch(() => undefined);
    })
    .catch(() => {
      if (cache.get(key) !== value) return;
      // IPC 异常兜底：回退明文，不阻断功能（与加密不可用同等级告警）
      warnPlaintextFallback();
      try {
        localStorage.setItem(key, value);
      } catch {
        console.warn(`[secureStore] 明文回退写入 ${key} 超出配额，本次仅保留在内存`);
        return;
      }
      if (fileKey) void window.yolen?.saveStore?.(fileKey, value).catch(() => undefined);
    });
}

/** 同步删除（清缓存 + 删 localStorage + 主进程文件置 null 防恢复旧数据） */
export function secureRemove(key: string): void {
  cache.delete(key);
  localStorage.removeItem(key);
  const fileKey = SECURE_KEYS.find(([k]) => k === key)?.[1];
  if (fileKey) void window.yolen?.saveStore?.(fileKey, null).catch(() => undefined);
}
