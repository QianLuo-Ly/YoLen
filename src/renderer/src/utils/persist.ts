/**
 * 通用持久化双写工具：
 * localStorage 负责当前 origin 的快速读写；主进程 userData 文件（经 IPC store:save）
 * 负责跨 origin 备份。启动时 syncAllFromDisk() 恢复，解决 dev 端口切换 / 打包后
 * origin 变化导致的配置"丢失"（localStorage 按 origin 隔离，端口一变就读不到）。
 */

/** localStorage key → 主进程文件 key 映射（需双写的数据统一登记在这里） */
const FILE_KEYS: Record<string, string> = {
  'yolen.db.connections': 'db.connections',
  'yolen.db.treeCache': 'db.treeCache',
  'yolen.ssh.connections': 'ssh.connections',
  'yolen.api.requests': 'api.requests',
  'yolen.api.history': 'api.history',
  'yolen.api.environments': 'api.environments',
  'yolen.api.collections': 'api.collections',
  'yolen.api.env': 'api.env',
  'yolen.settings': 'settings',
  'yolen.theme': 'theme',
  'yolen.accent': 'accent',
  'yolen.sidebarWidth': 'sidebarWidth'
};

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
  const fileKey = FILE_KEYS[key];
  if (fileKey) {
    void window.yolen?.saveStore?.(fileKey, parseValue(value));
  }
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
          void window.yolen?.saveStore?.(fileKey, parseValue(raw));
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
