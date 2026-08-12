import { rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * 清空构建/打包产物（等价于 Maven clean）：
 * - out/  ：electron-vite 编译产物 + tsc 增量缓存（.tsbuildinfo）
 * - dist/ ：electron-builder 打包产物
 * 注意：build/ 是打包资源（图标等源文件），不属于产物，绝不清理。
 */
const rootDir = resolve(import.meta.dirname, '..');
const targets = ['out', 'dist'];

let cleaned = 0;
for (const name of targets) {
  const dir = resolve(rootDir, name);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    console.log(`已清理: ${name}/`);
    cleaned++;
  }
}

if (cleaned === 0) {
  console.log('没有需要清理的产物（out/ 与 dist/ 均不存在）');
} else {
  console.log('清理完成 ✓');
}
