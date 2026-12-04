import { lazyRequire } from './lazyRequire';

/**
 * 延迟加载 semver（首次调用才 require）。
 * 单一入口：驱动安装 / 版本检查 / 更新清单校验三处都需要它，各自内联一份会漂移。
 */
export function loadSemver(): typeof import('semver') {
  return lazyRequire<typeof import('semver')>('semver');
}
