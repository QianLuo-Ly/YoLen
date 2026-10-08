import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

/**
 * Vitest 配置：单测覆盖「纯函数」与「交互组件」两类。
 * - 纯函数（*.test.ts）：node 环境（占绝大多数，无 DOM 依赖，启动开销最小）
 * - 交互组件（*.test.tsx）：文件顶部以 `// @vitest-environment jsdom` 按需切换环境，
 *   而不是把 jsdom 强加给所有用例——否则每个纯函数测试都要付出构建 DOM 的成本
 * - 别名与 electron.vite.config.mts 对齐（@shared / @）
 * - 测试文件与源码同目录（*.test.ts / *.test.tsx），符合 feature-based 约定
 */
export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('src/shared', import.meta.url)),
      '@': fileURLToPath(new URL('src/renderer/src', import.meta.url))
    }
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'node'
  }
});
