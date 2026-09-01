import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  rmSync
} from 'node:fs';
import { resolve, join, sep, dirname } from 'node:path';
import { createHash } from 'node:crypto';
// CJS 依赖具名导入（tar v7 / @electron/asar 无 default 导出）
import { listPackage, extractFile, statFile } from '@electron/asar';
import { c as tarCreate } from 'tar';

/**
 * 发版辅助脚本（增量更新配套）：
 *   npm run release -- --notes "更新说明"   # 一键：build:win + 本脚本
 *   node scripts/release.mjs --notes "更新说明"   # 仅本脚本（需 dist 已有安装包）
 *
 * 前置：已改好 package.json 版本（本脚本从 package.json 读取版本号）。
 * 行为：
 *   1. 读取 package.json 版本，校验 dist/YoLen-{version}-setup.exe 已构建
 *   2. 计算安装包 sha512（base64）
 *   3. 生成 updates/latest.yml（electron-updater 兜底用；files[].url 为 Gitee Release 附件绝对直链）
 *   4. 更新 version.json（检查更新 + 下载更新的单一事实源：version/notes/url/sha512/delta）
 *   5. 生成 updates/manifest-{version}.json（本次发布全量文件清单：asar 条目 + unpacked + 根文件，
 *      供下一次发版计算增量包；须随仓库提交）
 *   6. 对比上一版本清单，生成内容级增量包 delta-{prev}-to-{version}.tar.gz
 *      （只含变化的 asar 条目/unpacked 文件/根文件 + manifest.json）
 *   7. 打印发版清单（上传附件 / 提交推送）
 *
 * 增量更新背景（详见 src/main/updater/delta.ts）：Gitee 免费 CDN 不支持 HTTP Range，
 * electron-updater 的 blockmap 差量必然失败；改为「内容级增量」：客户端以本地已安装的
 * app.asar 为基线，下载增量包后用 @electron/asar 重建新版本，自更新替换重启。
 *
 * 之后人工执行：
 *   - 上传 YoLen-{version}-setup.exe、.blockmap、delta-{prev}-to-{version}.tar.gz 到
 *     Gitee Release（tag=v{version}）
 *   - git add updates/latest.yml updates/manifest-{version}.json version.json && commit && push
 *     （push 后已装软件点击「检查更新」即可发现新版本——检查只依赖 version.json）
 *
 * 注意：
 *   - 首个启用本脚本的版本不会生成增量包（无上一版本 manifest），该次升级为全量；
 *     之后每次发版自动生成紧邻版本间的增量包，客户端逐版本升级即走增量。
 *   - 若上一版本发布时未生成 manifest，可先对上一版本（已构建的 dist）跑一次本脚本补生成。
 */
const rootDir = resolve(import.meta.dirname, '..');
const OWNER = 'YoLen_Ly';
const REPO = 'yolen';
const PRODUCT = 'YoLen';
const RELEASE_BASE = `https://gitee.com/${OWNER}/${REPO}/releases/download`;
/** 根文件（resources 根目录、不入 asar）在增量包/清单中的路径前缀，与客户端约定一致 */
const ROOT_PREFIX = 'root/';
/** 增量包超过该体积时告警（增量收益趋近于零，可考虑不发增量） */
const DELTA_SIZE_WARN_MB = 50;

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
const winUnpackedDir = resolve(rootDir, 'dist', 'win-unpacked');
const resourcesDir = join(winUnpackedDir, 'resources');
const asarPath = join(resourcesDir, 'app.asar');

if (!existsSync(setupFile)) {
  console.error(`✗ 未找到安装包：dist/${setupName}`);
  console.error('  请先改好 package.json 版本并执行 npm run build:win');
  process.exit(1);
}
if (!existsSync(asarPath)) {
  console.error(`✗ 未找到构建产物：dist/win-unpacked/resources/app.asar`);
  console.error('  内容级增量需要 win-unpacked 构建产物（npm run build:win 会自动生成）');
  process.exit(1);
}

const buffer = readFileSync(setupFile);
const sha512 = createHash('sha512').update(buffer).digest('base64');
const size = buffer.length;
const releaseUrl = `${RELEASE_BASE}/v${version}/${setupName}`;

const blockmapName = `${setupName}.blockmap`;
const blockmapFile = resolve(rootDir, 'dist', blockmapName);
if (!existsSync(blockmapFile)) {
  console.error(`✗ 未找到差量索引：dist/${blockmapName}`);
  console.error('  增量更新需要 blockmap（electron-builder 构建时自动生成）');
  process.exit(1);
}

/* ───────────────────────── 全量清单（manifest-{version}.json） ───────────────────────── */

function sha512Buf(buf) {
  return createHash('sha512').update(buf).digest('base64');
}

/** 归一化 asar 条目路径：反斜杠 → /，去掉前导分隔符（listPackage 在 Windows 返回 \ 分隔） */
function normalizeAsarPath(p) {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 读取官方 app.asar 的全部文件条目（路径 + size + sha512 + unpacked 标记）。
 * listPackage({isPack:true}) 返回形如 `pack   : \out\main\index.js` / `unpack : \...` 的行。
 */
function collectAsarEntries() {
  const lines = listPackage(asarPath, { isPack: true });
  const entries = [];
  for (const line of lines) {
    const m = /^(pack|unpack)\s*:\s*(.+)$/.exec(line);
    if (!m) continue;
    const rel = normalizeAsarPath(m[2]);
    if (!rel) continue;
    const native = rel.split('/').join(sep);
    // listPackage 也会列出目录条目；目录不入清单（statFile 返回带 files 的节点）
    const info = statFile(asarPath, native);
    if (info && 'files' in info) continue;
    const content = extractFile(asarPath, native);
    entries.push({
      path: rel,
      size: content.length,
      sha512: sha512Buf(content),
      unpacked: m[1] === 'unpack'
    });
  }
  return entries;
}

/** resources 根目录的非 asar 文件（extraResources 等），路径以 root/ 前缀记录 */
function collectRootFiles() {
  const names = readdirSync(resourcesDir).filter(
    (n) => statSync(join(resourcesDir, n)).isFile() && n !== 'app.asar' && !n.startsWith('app.asar.')
  );
  return names.map((n) => {
    const content = readFileSync(join(resourcesDir, n));
    return { path: `${ROOT_PREFIX}${n}`, size: content.length, sha512: sha512Buf(content) };
  });
}

console.log(`✓ 读取构建产物：app.asar（${(statSync(asarPath).size / 1024 / 1024).toFixed(1)} MB）`);
const entries = collectAsarEntries();
const rootFiles = collectRootFiles();
console.log(`  全量清单条目：asar ${entries.length}（含 unpacked ${entries.filter((e) => e.unpacked).length}）+ 根文件 ${rootFiles.length}`);

const manifestPath = resolve(rootDir, 'updates', `manifest-${version}.json`);
writeFileSync(
  manifestPath,
  JSON.stringify({ version, entries, rootFiles }, null, 2) + '\n',
  'utf-8'
);
console.log(`✓ 已生成 updates/manifest-${version}.json（${(statSync(manifestPath).size / 1024).toFixed(1)} KB）`);

/* ───────────────────────── 增量包（delta-{prev}-to-{version}.tar.gz） ───────────────────────── */

const vjPath = resolve(rootDir, 'version.json');
const vj = JSON.parse(readFileSync(vjPath, 'utf-8'));
const prevVersion = typeof vj.version === 'string' ? vj.version : null;

let deltaInfo = null;
if (prevVersion) {
  const prevManifestPath = resolve(rootDir, 'updates', `manifest-${prevVersion}.json`);
  if (existsSync(prevManifestPath)) {
    const prev = JSON.parse(readFileSync(prevManifestPath, 'utf-8'));
    const prevMap = new Map(
      [...(prev.entries ?? []), ...(prev.rootFiles ?? [])].map((e) => [e.path, e])
    );
    const newList = [...entries, ...rootFiles];
    const newMap = new Map(newList.map((e) => [e.path, e]));

    const changed = newList.filter((e) => {
      const old = prevMap.get(e.path);
      return !old || old.size !== e.size || old.sha512 !== e.sha512;
    });
    const removed = [...prevMap.keys()].filter((p) => !newMap.has(p));

    if (changed.length > 0 || removed.length > 0) {
      const deltaWorkDir = resolve(rootDir, 'dist', `delta-work-${version}`);
      rmSync(deltaWorkDir, { recursive: true, force: true });
      const filesDir = join(deltaWorkDir, 'files');
      for (const e of changed) {
        const outPath = join(filesDir, ...e.path.split('/'));
        mkdirSync(dirname(outPath), { recursive: true });
        if (e.path.startsWith(ROOT_PREFIX)) {
          // 根文件：直接读 resources 目录
          writeFileSync(outPath, readFileSync(join(resourcesDir, e.path.slice(ROOT_PREFIX.length))));
        } else {
          // asar 条目：从官方 asar 读取（unpacked 条目自动从 app.asar.unpacked 读取）
          const buf = extractFile(asarPath, e.path.split('/').join(sep));
          writeFileSync(outPath, buf);
        }
      }
      const deltaManifest = {
        format: 1,
        from: prevVersion,
        to: version,
        // 官方构建全部 unpacked 路径：客户端重建 asar 时逐文件打 unpacked 标记
        // （不用 glob：@electron/asar 的 unpack glob 在 Windows 上失效，见 src/main/updater/delta.ts）
        unpacked: entries.filter((e) => e.unpacked).map((e) => e.path),
        files: changed.map((e) => ({ path: e.path, sha512: e.sha512, size: e.size })),
        removed
      };
      writeFileSync(join(deltaWorkDir, 'manifest.json'), JSON.stringify(deltaManifest), 'utf-8');

      const deltaName = `${PRODUCT}-${version}-delta-from-${prevVersion}.tar.gz`;
      const deltaFile = resolve(rootDir, 'dist', deltaName);
      await tarCreate(
        {
          gzip: true,
          file: deltaFile,
          cwd: deltaWorkDir,
          portable: true
        },
        ['manifest.json', 'files']
      );
      const deltaBuf = readFileSync(deltaFile);
      deltaInfo = {
        from: prevVersion,
        url: `${RELEASE_BASE}/v${version}/${deltaName}`,
        sha512: sha512Buf(deltaBuf),
        size: deltaBuf.length
      };
      console.log(
        `✓ 已生成增量包 dist/${deltaName}（${(deltaBuf.length / 1024 / 1024).toFixed(1)} MB，变化 ${changed.length} / 删除 ${removed.length}）`
      );
      if (deltaBuf.length / 1024 / 1024 > DELTA_SIZE_WARN_MB) {
        console.warn(
          `⚠ 增量包超过 ${DELTA_SIZE_WARN_MB}MB，增量收益有限；可考虑本次不发布增量（客户端自动回退全量）`
        );
      }
      rmSync(deltaWorkDir, { recursive: true, force: true });
    } else {
      console.log('  与上一版本无文件差异，跳过增量包生成');
    }
  } else {
    console.warn(
      `⚠ 未找到上一版本清单 updates/manifest-${prevVersion}.json，本次不生成增量包（该版本升级为全量）。`
    );
    console.warn(`  可对上一版本（已构建 dist）补跑一次本脚本生成 manifest，之后即可正常出增量包。`);
  }
} else {
  console.warn('⚠ version.json 缺少 version 字段，跳过增量包生成');
}

/* ───────────────────────── updates/latest.yml ───────────────────────── */

const releaseNotes = notes ? `releaseNotes: ${JSON.stringify(notes)}\n` : '';
const yml = [
  `version: ${version}`,
  'files:',
  `  - url: ${releaseUrl}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: ${setupName}`,
  `sha512: ${sha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  releaseNotes.replace(/\n$/, '')
]
  .filter(Boolean)
  .join('\n') + '\n';

mkdirSync(resolve(rootDir, 'updates'), { recursive: true });
writeFileSync(resolve(rootDir, 'updates', 'latest.yml'), yml, 'utf-8');

/* ───────────────────────── version.json（检查 + 下载的单一事实源） ───────────────────────── */

vj.version = version;
if (notes) vj.notes = notes;
vj.url = releaseUrl;
// sha512：客户端下载后完整性校验（防下载损坏/被篡改）
vj.sha512 = sha512;
// delta：内容级增量包（客户端 currentVersion === delta.from 时走增量自更新）
if (deltaInfo) {
  vj.delta = deltaInfo;
} else {
  delete vj.delta;
}
writeFileSync(vjPath, JSON.stringify(vj, null, 2) + '\n', 'utf-8');

console.log(`✓ 已生成 updates/latest.yml（version=${version}，sha512 已计算，electron-updater 兜底用）`);
console.log(`✓ 已更新 version.json（url=${releaseUrl}${deltaInfo ? '，delta 已写入' : '，无 delta（本次全量）'}）`);
console.log('────────────────────────────────────────');
console.log('发版清单：');
console.log(' 1. 上传到 Gitee Release（tag=v' + version + '）：');
console.log(`    - ${setupName}（${(size / 1024 / 1024).toFixed(1)} MB）`);
console.log(`    - ${blockmapName}（差量索引）`);
if (deltaInfo) {
  console.log(`    - ${PRODUCT}-${version}-delta-from-${prevVersion}.tar.gz（内容级增量包，客户端增量更新用）`);
}
console.log(' 2. 提交并推送：');
console.log(
  '    git add updates/latest.yml updates/manifest-' + version + '.json version.json && git commit -m "chore(release): v' + version + '" && git push'
);
