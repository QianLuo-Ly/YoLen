/**
 * 职责：通用持久化双写——localStorage 负责当前 origin 的快速读写，主进程 userData 文件
 *       （经 IPC store:save）负责跨 origin 备份。解决 dev 端口切换 / 打包后 origin 变化
 *       导致的配置「丢失」（localStorage 按 origin 隔离）。
 * 启动策略（首帧不等数据）：
 * - syncCriticalFromDisk()：首帧前同步「防闪烁」关键键（主题 / 强调色 / 设置 / 侧栏宽度），
 *   同步后再挂载，避免主题闪烁与布局跳动；
 * - syncRestFromDisk()：首帧后后台同步其余键（连接 / 历史 / 缓存），完成后广播
 *   STORE_SYNCED_EVENT，各 store 失效内存缓存并刷新（防空列表被永久缓存）。
 */

import { STORE_ALLOWED_KEY_PREFIXES } from '@shared/types/settings';

/**
 * localStorage key → 主进程文件 key 映射。
 * file key 必须与 shared/types/settings.ts 的 STORE_ALLOWED_KEYS 对齐（单一事实源），
 * 新增持久化键时两处同步修改（此处加映射 + shared 加白名单）。
 */
const FILE_KEYS: Record<string, string> = {
  'yolen.db.connections': 'db.connections',
  'yolen.db.groups': 'db.groups',
  'yolen.db.treeCache': 'db.treeCache',
  'yolen.sql.history': 'db.sqlHistory',
  'yolen.mq.connections': 'mq.connections',
  'yolen.mq.groups': 'mq.groups',
  'yolen.ssh.connections': 'ssh.connections',
  'yolen.ssh.groups': 'ssh.groups',
  'yolen.api.requests': 'api.requests',
  'yolen.api.history': 'api.history',
  'yolen.api.environments': 'api.environments',
  'yolen.api.collections': 'api.collections',
  'yolen.api.env': 'api.env',
  'yolen.api.active-env': 'api.activeEnv',
  'yolen.api.reqPanelHeight': 'api.reqPanelHeight',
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
 * 文件端必须显式置 null：否则启动时的后台同步（syncRestFromDisk）会把磁盘旧数据恢复回来。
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
 * 单个键的双向同步（disk 为该键在磁盘上的值，无数据时传 null）：
 * - 本地有数据：备份到文件（以本地为准，防覆盖）
 * - 本地为空而文件有数据（端口切换/打包后）：恢复到 localStorage
 */
function applySync(localKey: string, fileKey: string, disk: unknown): void {
  const raw = localStorage.getItem(localKey);
  const diskValue = disk ?? null;
  if (raw !== null && raw !== '') {
    if (JSON.stringify(parseValue(raw)) !== JSON.stringify(diskValue)) {
      // 双写失败不阻断（主进程可能因大小限制等拒绝）
      void window.yolen?.saveStore?.(fileKey, parseValue(raw)).catch(() => undefined);
    }
  } else if (diskValue !== null) {
    // 字符串（含 safeStorage 密文）必须原样写入，JSON.stringify 会加引号破坏密文前缀
    localStorage.setItem(
      localKey,
      typeof diskValue === 'string' ? diskValue : JSON.stringify(diskValue)
    );
  }
}

/**
 * 批量同步一组键。
 * 磁盘值一次 IPC 批量取回（此前每个键一次 STORE_LOAD，首帧前的 4 个关键键白付 4 次往返）；
 * 批量通道不可用（旧 preload / 读取失败）时退回逐键同步，保证行为不退化。
 */
async function syncKeys(entries: Array<[string, string]>): Promise<void> {
  if (entries.length === 0) return;
  let diskMap: Record<string, unknown> | null = null;
  try {
    diskMap = (await window.yolen?.loadStoreMany?.(entries.map(([, fileKey]) => fileKey))) ?? null;
  } catch {
    // 批量读取失败：diskMap 保持 null，走下方逐键降级路径
  }
  if (diskMap) {
    for (const [localKey, fileKey] of entries) {
      try {
        applySync(localKey, fileKey, diskMap[fileKey]);
      } catch {
        // 单个键同步失败不阻断其余键
      }
    }
    return;
  }
  for (const [localKey, fileKey] of entries) {
    try {
      applySync(localKey, fileKey, (await window.yolen?.loadStore?.(fileKey)) ?? null);
    } catch {
      // 单个键同步失败不阻断其余键
    }
  }
}

/** 首帧前必须同步的关键键（首帧渲染直接读取，防主题闪烁 / 侧栏宽度跳动） */
const CRITICAL_KEYS = new Set([
  'yolen.theme',
  'yolen.accent',
  'yolen.settings',
  'yolen.sidebarWidth'
]);

/** 后台同步完成事件：syncRestFromDisk + initSecureStore 完成后由 main.tsx 派发，store 失效缓存并刷新 */
export const STORE_SYNCED_EVENT = 'yolen:store-synced';

/** 订阅后台同步完成事件（store 模块顶层调用；node 测试环境无 window 时静默跳过） */
export function onStoreSynced(listener: () => void): void {
  if (typeof window === 'undefined') return;
  window.addEventListener(STORE_SYNCED_EVENT, listener);
}

/** 首帧前同步关键键（并发；仅主题/设置等 4 个防闪烁键，毫秒级，不阻塞首帧） */
export async function syncCriticalFromDisk(): Promise<void> {
  await syncKeys(Object.entries(FILE_KEYS).filter(([localKey]) => CRITICAL_KEYS.has(localKey)));
}

/**
 * 恢复**动态键**（`ssh.forwards.<connId>` / `db.colwidths.<connId>.<table>`）。
 *
 * 这些键名带 id，渲染层启动时无法先验枚举，因此 static 的 FILE_KEYS 遍历永远碰不到它们——
 * 表现为「规则/列宽写得到磁盘，换 origin 后却读不回来」。这里反向向前缀要一遍清单：
 * 主进程扫存储目录返回 `{fileKey: value}`，再按 `yolen.<fileKey>` 还原成 localStorage 键。
 *
 * 单个前缀失败只跳过该前缀；旧 preload 没有该方法时整体静默跳过（行为不退化）。
 */
async function syncPrefixKeys(): Promise<void> {
  const loadPrefix = window.yolen?.loadStorePrefix;
  if (!loadPrefix) return;
  await Promise.all(
    FILE_KEY_PREFIXES.map(async ([localPrefix, filePrefix]) => {
      try {
        const diskMap = (await loadPrefix(filePrefix)) ?? {};
        for (const [fileKey, value] of Object.entries(diskMap)) {
          if (!fileKey.startsWith(filePrefix)) continue;
          applySync(`${localPrefix}${fileKey.slice(filePrefix.length)}`, fileKey, value);
        }
      } catch {
        // 单个前缀恢复失败不阻断其余前缀
      }
    })
  );
}

/** 首帧后后台同步其余键（连接/历史/树缓存等；完成后调用方广播 STORE_SYNCED_EVENT） */
export async function syncRestFromDisk(): Promise<void> {
  await syncKeys(Object.entries(FILE_KEYS).filter(([localKey]) => !CRITICAL_KEYS.has(localKey)));
  await syncPrefixKeys();
}
