import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

/**
 * Vitest 配置：单测目标为 src 下的纯函数（parseLog / monitor / curl / tests / genCode / shared utils）。
 * - 别名与 electron.vite.config.mts 对齐（@shared / @）
 * - node 环境即可（被测函数无 DOM 依赖）
 * - 测试文件与源码同目录（*.test.ts），符合 feature-based 约定
 */
export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('src/shared', import.meta.url)),
      '@': fileURLToPath(new URL('src/renderer/src', import.meta.url))
    }
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node'
  }
});
