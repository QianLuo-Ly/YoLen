import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

/**
 * 发版辅助脚本：
 *   pnpm run release -- --notes "更新说明"        # 一键：build:win + 本脚本
 *   node scripts/release.mjs --notes "更新说明"   # 仅本脚本（需 dist 已有安装包）
 *
 * 前置：已改好 package.json 版本（本脚本从 package.json 读取版本号）。
 * 行为：
 *   1. 读取 package.json 版本，校验 dist/YoLen-{version}-setup.exe 已构建
 *   2. 计算安装包 sha512（base64）
 *   3. 更新 version.json（检查更新 + 下载更新的单一事实源：
 *      version/notes/githubUrl（主）/url（备用，旧客户端兼容）/sha512）
 *   4. 打印发版清单（上传附件 / 提交推送）
 *
 * 之后人工执行：
 *   - 上传 YoLen-{version}-setup.exe 到 GitHub Release（主）与 Gitee Release（备用），tag=v{version}
 *   - git add version.json && commit && git push && git push gitee
 *     （两份清单同步推送后，新客户端优先 GitHub、失败回退 Gitee；旧客户端继续走 Gitee url）
 */
const rootDir = resolve(import.meta.dirname, '..');
const GITHUB_OWNER = 'QianLuo-Ly';
const GITHUB_REPO = 'YoLen';
const GITEE_OWNER = 'YoLen_Ly';
const GITEE_REPO = 'yolen';
const PRODUCT = 'YoLen';
const GITHUB_RELEASE_BASE = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download`;
const GITEE_RELEASE_BASE = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases/download`;

function parseArgs(argv) {
  const out = { notes: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--notes') out.notes = argv[i + 1] ?? '';
  }
  return out;
}

const { notes } = parseArgs(process.argv.slice(2));

const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf-8'));
const version = pkg.version;
const setupName = `${PRODUCT}-${version}-setup.exe`;
const setupFile = resolve(rootDir, 'dist', setupName);

if (!existsSync(setupFile)) {
  console.error(`✗ 未找到安装包：dist/${setupName}`);
  console.error('  请先改好 package.json 版本并执行 pnpm run build:win');
  process.exit(1);
}

const buffer = readFileSync(setupFile);
const sha512 = createHash('sha512').update(buffer).digest('base64');
const size = buffer.length;
// 主通道：GitHub Release；备用：Gitee Release
const githubUrl = `${GITHUB_RELEASE_BASE}/v${version}/${setupName}`;
const giteeUrl = `${GITEE_RELEASE_BASE}/v${version}/${setupName}`;

/* ───────────────────────── version.json（检查 + 下载的单一事实源） ───────────────────────── */

const vjPath = resolve(rootDir, 'version.json');
const vj = JSON.parse(readFileSync(vjPath, 'utf-8'));
// 字段语义：
// - githubUrl：GitHub Releases（新客户端主通道）
// - url：Gitee Releases（旧客户端白名单只认 gitee.com 且只读本字段，必须保留）
const nextManifest = {
  version,
  notes: notes || vj.notes,
  githubUrl,
  url: giteeUrl,
  // sha512：客户端下载后完整性校验（防下载损坏/被篡改；两处附件为同一构建产物）
  sha512
};
writeFileSync(vjPath, JSON.stringify(nextManifest, null, 2) + '\n', 'utf-8');

console.log(`✓ 已更新 version.json（version=${version}）`);
console.log(`    GitHub（主通道）：${githubUrl}`);
console.log(`    Gitee（备用/旧客户端兼容）：${giteeUrl}`);
console.log('────────────────────────────────────────');
console.log('发版清单：');
console.log(' 1. 上传安装包到两个 Release（tag=v' + version + '，两处附件名必须一致）：');
console.log('    - GitHub Release（主通道）');
console.log('    - Gitee Release（备用 / 旧客户端自动更新）');
console.log(`    附件：${setupName}（${(size / 1024 / 1024).toFixed(1)} MB）`);
console.log(' 2. 提交并同时推送两个仓库（清单未同步到 Gitee = 旧客户端检查不到）：');
console.log(
  '    git add version.json && git commit -m "chore(release): 更新 ' +
    version +
    ' 安装包下载地址与校验值" && git push && git push gitee'
);
