import { isDriverInstalled, loadDriverCjs } from './install';
import type { DriverSpec } from './registry';

/** 驱动模块缓存（按需加载一次；key = package@entry 字符串） */
const driverCache = new Map<string, unknown>();

/**
 * 加载驱动模块（未安装时抛出提示）；缓存 key 含 entry，避免入口变更后取到旧模块。
 * db.ts / mq.ts 共用，避免各 handler 重复实现驱动加载与缓存。
 */
export function loadDriverModule(spec: DriverSpec): unknown {
  const cacheKey = `${spec.package}@${spec.entry ?? spec.package}`;
  const cached = driverCache.get(cacheKey);
  if (cached) return cached;
  if (!isDriverInstalled(spec)) {
    throw new Error(`驱动未安装（${spec.package}），请先下载驱动`);
  }
  const mod = loadDriverCjs(spec);
  driverCache.set(cacheKey, mod);
  return mod;
}

/** 驱动重装/升级后清缓存，使新版本驱动生效（下载成功回调调用） */
export function clearDriverCache(): void {
  driverCache.clear();
}
