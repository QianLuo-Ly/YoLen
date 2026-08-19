/**
 * 通用持久化双写工具：
 * localStorage 负责当前 origin 的快速读写；主进程 userData 文件（经 IPC store:save）
 * 负责跨 origin 备份。启动时 syncAllFromDisk() 恢复，解决 dev 端口切换 / 打包后
 * origin 变化导致的配置"丢失"（localStorage 按 origin 隔离，端口一变就读不到）。
 */

import { STORE_ALLOWED_KEY_PREFIXES } from '@shared/types/settings';

/**
 * localStorage key → 主进程文件 key 映射。
 * file key 必须与 shared/types/settings.ts 的 STORE_ALLOWED_KEYS 对齐（单一事实源），
 * 新增持久化键时两处同步修改（此处加映射 + shared 加白名单）。
 */
const FILE_KEYS: Record<string, string> = {
  'yolen.db.connections': 'db.connections',
  'yolen.db.treeCache': 'db.treeCache',
  'yolen.sql.history': 'db.sqlHistory',
  'yolen.mq.connections': 'mq.connections',
  'yolen.ssh.connections': 'ssh.connections',
  'yolen.api.requests': 'api.requests',
  'yolen.api.history': 'api.history',
  'yolen.api.environments': 'api.environments',
  'yolen.api.collections': 'api.collections',
  'yolen.api.env': 'api.env',
  'yolen.api.active-env': 'api.activeEnv',
  'yolen.settings': 'settings',
  'yolen.theme': 'theme',
  'yolen.accent': 'accent',
  'yolen.sidebarWidth': 'sidebarWidth',
  'yolen.lastUpdateCheckAt': 'lastUpdateCheckAt'
};

/** 动态 key 前缀 → 主进程文件 key 前缀（前缀与 STORE_ALLOWED_KEY_PREFIXES 对齐） */
const FILE_KEY_PREFIXES: [string, string][] = STORE_ALLOWED_KEY_PREFIXES.map((p) => [
  `yolen.${p}`,
  p
]);

/** 由 localStorage key 推导主进程文件 key（静态映射优先，其次前缀映射） */
function fileKeyOf(localKey: string): string | null {
  if (FILE_KEYS[localKey]) return FILE_KEYS[localKey];
  for (const [prefix, filePrefix] of FILE_KEY_PREFIXES) {
    if (localKey.startsWith(prefix)) return filePrefix + localKey.slice(prefix.length);
  }
  return null;
}

/** 解析值（JSON 或原样字符串） */
function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * 写入 localStorage 并双写到主进程文件。
 * 所有持久化模块统一走这里，避免换端口/打包后丢配置。
 */
export function persistLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // localStorage 不可用（容量/隐私模式）不阻断
  }
  const fileKey = fileKeyOf(key);
  if (fileKey) {
    // 双写失败不阻断本地写入（主进程 STORE_SAVE 可能因大小限制等拒绝）
    void window.yolen?.saveStore?.(fileKey, parseValue(value)).catch(() => undefined);
  }
}

/**
 * 删除本地数据（localStorage + 主进程文件置 null）。
 * 文件端必须显式置 null：否则 syncAllFromDisk 会在下次启动时把磁盘旧数据恢复回来。
 */
export function removePersisted(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // localStorage 不可用不阻断
  }
  const fileKey = fileKeyOf(key);
  if (fileKey) void window.yolen?.saveStore?.(fileKey, null).catch(() => undefined);
}

/** 按 localStorage 前缀批量删除（动态 key，如列宽记忆 yolen.db.colwidths.<connId>），返回删除条数 */
export function removePersistedByPrefix(prefix: string): number {
  let removed = 0;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(prefix)) {
      removePersisted(key);
      removed++;
    }
  }
  return removed;
}

/**
 * 启动时（App 挂载前）执行：对每个登记键做双向同步——
 * - 本地有数据：备份到文件（以本地为准，防覆盖）
 * - 本地为空而文件有数据（端口切换/打包后）：恢复到 localStorage
 */
export async function syncAllFromDisk(): Promise<void> {
  for (const [localKey, fileKey] of Object.entries(FILE_KEYS)) {
    try {
      const disk = (await window.yolen?.loadStore?.(fileKey)) ?? null;
      const raw = localStorage.getItem(localKey);
      if (raw !== null && raw !== '') {
        if (JSON.stringify(parseValue(raw)) !== JSON.stringify(disk)) {
          // 双写失败不阻断（主进程可能因大小限制等拒绝）
          void window.yolen?.saveStore?.(fileKey, parseValue(raw)).catch(() => undefined);
        }
      } else if (disk !== null && disk !== undefined) {
        // 字符串（含 safeStorage 密文）必须原样写入，JSON.stringify 会加引号破坏密文前缀
        localStorage.setItem(localKey, typeof disk === 'string' ? disk : JSON.stringify(disk));
      }
    } catch {
      // 单个键同步失败不阻断其余键
    }
  }
}
