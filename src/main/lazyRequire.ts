import { createRequire } from 'module';

/**
 * 延迟 require 外部依赖：首次调用才真正加载模块。
 *
 * 背景：主进程启动即注册全部 IPC handler，若 handler 模块顶层静态 import
 * 重依赖（ssh2 / electron-updater / tar / semver 等），进程启动时就会被全部
 * require（实测 ~370ms）。改为本函数按需加载后，重依赖只在首次实际使用时
 * 才 require（Node 模块缓存保证只加载一次），启动期零开销。
 *
 * 用法：`lazyRequire<typeof import('semver').default>('semver')`
 */
const nodeRequire = createRequire(__filename);
const cache = new Map<string, unknown>();

export function lazyRequire<T>(id: string): T {
  let mod = cache.get(id);
  if (mod === undefined) {
    mod = nodeRequire(id);
    cache.set(id, mod);
  }
  return mod as T;
}
