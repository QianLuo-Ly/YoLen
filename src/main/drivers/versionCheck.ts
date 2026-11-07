import { lazyRequire } from '../lazyRequire';

/** 延迟加载 semver（与 install.ts 同款：首次用到才 require，不随主进程启动加载） */
function loadSemver(): typeof import('semver') {
  return lazyRequire<typeof import('semver')>('semver');
}

/**
 * 判断驱动是否有范围内可更新版本（纯函数，独立文件便于单测——
 * install.ts 顶层 import electron 不可直测）。
 *
 * 语义：已安装且 installed < latestInRange 才算可更新。
 * - 未安装 → false（走「下载驱动」，不是「更新」）
 * - 任一版本号非法（磁盘 package.json 损坏 / 元数据异常）→ false，宁可不提示也不误报
 */
export function isUpdateAvailable(
  installed: string | null,
  latestInRange: string | null
): boolean {
  if (!installed || !latestInRange) return false;
  const semver = loadSemver();
  if (!semver.valid(installed) || !semver.valid(latestInRange)) return false;
  return semver.lt(installed, latestInRange);
}
