/**
 * 启动性能诊断（仅当 YOLEN_PERF=1 时输出，正常运行时零开销）。
 * 用于底座排查：量化「主进程就绪 → IPC 注册 → 窗口创建 → 首帧展示」各阶段耗时。
 */
export const PERF_ENABLED = process.env.YOLEN_PERF === '1';

const t0 = Date.now();

export function perfLog(tag: string): void {
  if (PERF_ENABLED) {
    console.log(`[perf:main] ${tag}: ${Date.now() - t0}ms`);
  }
}
