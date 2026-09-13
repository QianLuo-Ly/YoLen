import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

/**
 * 发版辅助脚本：
 *   npm run release -- --notes "更新说明"        # 一键：build:win + 本脚本
 *   node scripts/release.mjs --notes "更新说明"   # 仅本脚本（需 dist 已有安装包）
 *
 * 前置：已改好 package.json 版本（本脚本从 package.json 读取版本号）。
 * 行为：
 *   1. 读取 package.json 版本，校验 dist/YoLen-{version}-setup.exe 已构建
 *   2. 计算安装包 sha512（base64）
 *   3. 更新 version.json（检查更新 + 下载更新的单一事实源：version/notes/url/sha512）
 *   4. 打印发版清单（上传附件 / 提交推送）
 *
 * 之后人工执行：
 *   - 上传 YoLen-{version}-setup.exe 到 Gitee Release（tag=v{version}）
 *   - git add version.json && commit && push
 *     （push 后已装软件点击「检查更新」即可发现新版本——检查只依赖 version.json）
 */
const rootDir = resolve(import.meta.dirname, '..');
const OWNER = 'YoLen_Ly';
const REPO = 'yolen';
const PRODUCT = 'YoLen';
const RELEASE_BASE = `https://gitee.com/${OWNER}/${REPO}/releases/download`;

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
  console.error('  请先改好 package.json 版本并执行 npm run build:win');
  process.exit(1);
}

const buffer = readFileSync(setupFile);
const sha512 = createHash('sha512').update(buffer).digest('base64');
const size = buffer.length;
const releaseUrl = `${RELEASE_BASE}/v${version}/${setupName}`;

/* ───────────────────────── version.json（检查 + 下载的单一事实源） ───────────────────────── */

const vjPath = resolve(rootDir, 'version.json');
const vj = JSON.parse(readFileSync(vjPath, 'utf-8'));
vj.version = version;
if (notes) vj.notes = notes;
vj.url = releaseUrl;
// sha512：客户端下载后完整性校验（防下载损坏/被篡改）
vj.sha512 = sha512;
writeFileSync(vjPath, JSON.stringify(vj, null, 2) + '\n', 'utf-8');

console.log(`✓ 已更新 version.json（version=${version}，url=${releaseUrl}）`);
console.log('────────────────────────────────────────');
console.log('发版清单：');
console.log(' 1. 上传到 Gitee Release（tag=v' + version + '）：');
console.log(`    - ${setupName}（${(size / 1024 / 1024).toFixed(1)} MB）`);
console.log(' 2. 提交并推送：');
console.log(
  '    git add version.json && git commit -m "chore(release): v' + version + '" && git push'
);
