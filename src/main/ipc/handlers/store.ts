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

let cache: Record<string, unknown> | null = null;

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

async function writeStore(map: Record<string, unknown>): Promise<void> {
  const file = join(app.getPath('userData'), STORE_FILE);
  await writeFile(file, JSON.stringify(map), 'utf-8');
}

export function registerStoreHandlers(): void {
  ipcMain.handle(IpcChannels.STORE_LOAD, async (_event, key: string): Promise<unknown> => {
    const map = await readStore();
    return map[key] ?? null;
  });
  ipcMain.handle(IpcChannels.STORE_SAVE, async (_event, key: string, value: unknown): Promise<void> => {
    const map = await readStore();
    map[key] = value;
    cache = map;
    await writeStore(map);
  });
}
