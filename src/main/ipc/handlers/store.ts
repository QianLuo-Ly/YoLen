import { app, ipcMain } from 'electron';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { IpcChannels } from '@shared/types/ipc';

/**
 * 通用键值存储：持久化到 userData/yolen-store.json。
 * 与渲染层 localStorage 双写配合，解决 dev 端口切换 / 打包后 origin
 * 变化导致的 localStorage 数据"丢失"问题（localStorage 按 origin 隔离）。
 */
const STORE_FILE = 'yolen-store.json';
/** 单值序列化后大小上限（防异常/被攻陷的渲染层写超大 JSON 填满磁盘） */
const MAX_VALUE_BYTES = 5 * 1024 * 1024;

let cache: Record<string, unknown> | null = null;
/** 写串行化队列：并发 STORE_SAVE 时防止 read-modify-write 互相覆盖 */
let writeChain: Promise<void> = Promise.resolve();

async function readStore(): Promise<Record<string, unknown>> {
  if (cache) return cache;
  try {
    const file = join(app.getPath('userData'), STORE_FILE);
    cache = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>;
  } catch {
    // 文件不存在或损坏：回退空存储
    cache = {};
  }
  return cache;
}

/** 串行化执行一次「读缓存 → 修改 → 写盘」，避免并发覆盖 */
function enqueueWrite(mutate: (map: Record<string, unknown>) => void): Promise<void> {
  const task = writeChain.then(async () => {
    const map = await readStore();
    mutate(map);
    const file = join(app.getPath('userData'), STORE_FILE);
    await writeFile(file, JSON.stringify(map), 'utf-8');
  });
  // 链上任何失败都不阻断后续写入（错误由调用方捕获）
  writeChain = task.catch(() => undefined);
  return task;
}

/** 合法存储 key 白名单（与渲染层 utils/persist.ts 的 FILE_KEYS 对齐：只允许登记过的键写入磁盘） */
const ALLOWED_KEYS = new Set([
  'db.connections',
  'db.treeCache',
  'db.sqlHistory',
  'mq.connections',
  'ssh.connections',
  'api.requests',
  'api.history',
  'api.environments',
  'api.collections',
  'api.env',
  'api.activeEnv',
  'settings',
  'theme',
  'accent',
  'sidebarWidth'
]);
/** 动态 key 前缀白名单（与 FILE_KEY_PREFIXES 对齐，如列宽/列顺序记忆 db.colwidths.<connId>） */
const ALLOWED_KEY_PREFIXES = ['db.colwidths.', 'db.colorder.'];

function isAllowedKey(key: string): boolean {
  if (ALLOWED_KEYS.has(key)) return true;
  return ALLOWED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function registerStoreHandlers(): void {
  ipcMain.handle(IpcChannels.STORE_LOAD, async (_event, key: string): Promise<unknown> => {
    const map = await readStore();
    return map[key] ?? null;
  });
  ipcMain.handle(
    IpcChannels.STORE_SAVE,
    async (_event, key: string, value: unknown): Promise<void> => {
      if (typeof key !== 'string' || !key.trim()) {
        throw new Error('存储键不能为空');
      }
      // 白名单校验：被攻陷渲染层不能写入任意 key 污染配置（与 persist.ts FILE_KEYS 对齐）
      if (!isAllowedKey(key)) {
        throw new Error(`存储键不在白名单内：${key}`);
      }
      // 大小限制：防异常数据撑爆 userData 磁盘
      const serialized = JSON.stringify(value);
      if (serialized !== undefined && serialized.length > MAX_VALUE_BYTES) {
        throw new Error('存储值过大（超过 5MB），已拒绝写入');
      }
      await enqueueWrite((map) => {
        map[key] = value;
      });
    }
  );
}
