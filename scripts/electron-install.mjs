import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * install 后主动补齐 Electron 二进制（等价于 electron@45 以前自带的 postinstall）。
 *
 * 背景（两件事叠一起）：
 * 1. electron@45 起包内不再声明 postinstall，dist 改为首次 require('electron') 时懒下载；
 * 2. pnpm 12 只从 .npmrc 读取 auth/registry/TLS/代理类配置，不再把 electron_mirror
 *    这类自定义项注入 npm_config_* 环境变量（npm 会注入），@electron/get 因而读不到镜像、
 *    回落 github.com 下载（国内常直接失败）。
 * 这里在 install 后读取 .npmrc 的 electron_mirror 转成 ELECTRON_MIRROR 再触发 install.js。
 * 幂等：dist 已就位时 install.js 的 isInstalled() 直接退出。
 */
const rootDir = resolve(import.meta.dirname, '..');
const installJs = resolve(rootDir, 'node_modules/electron/install.js');
if (!existsSync(installJs)) process.exit(0);

const env = { ...process.env };
if (!env.ELECTRON_MIRROR && !env.npm_config_electron_mirror) {
  const npmrc = resolve(rootDir, '.npmrc');
  if (existsSync(npmrc)) {
    const match = readFileSync(npmrc, 'utf8').match(/^\s*electron_mirror\s*=\s*(.+?)\s*$/m);
    if (match) env.ELECTRON_MIRROR = match[1].replace(/^["']|["']$/g, '');
  }
}

const result = spawnSync(process.execPath, [installJs], { stdio: 'inherit', env });
if (result.status !== 0) process.exit(result.status ?? 1);
