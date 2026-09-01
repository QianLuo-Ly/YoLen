import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join, resolve, sep } from 'path';
import { lazyRequire } from '../lazyRequire';
import type { UpdateDeltaInfo } from '@shared/types';

/**
 * 内容级增量更新核心（主进程）。
 *
 * 背景：Gitee 免费版附件 CDN（foruda.gitee.com）不支持 HTTP Range 请求
 * （实测 Range 请求返回 200 全量、无 accept-ranges 头），而 electron-updater 的
 * NSIS blockmap 差量下载依赖多段 Range（要求 206 / multipart/byteranges），
 * 因此差量更新在 Gitee 上必然失败、每次回退全量 90MB。
 *
 * 方案（内容级增量 + 自更新）：发布侧对比新旧版本 app.asar 的【条目】
 * （路径 + size + sha512）与 app.asar.unpacked / resources 根文件，生成只含
 * 变化文件的增量包（tar.gz）；客户端下载增量包后以【本地已安装的 app.asar】
 * 为基线重建新版本：
 *   1. extractAll 解出旧 asar 全部条目（unpacked 条目自动从 app.asar.unpacked 读取）
 *   2. 覆盖变化条目、删除移除条目（逐文件 sha512 校验）
 *   3. 用 @electron/asar 重新打包（unpack glob 与官方构建一致 → unpacked 集合一致）
 *   4. 后校验：变化条目逐条 sha512 + package.json 版本号
 *   5. 退出时由引导脚本（apply.ps1）原子替换 resources/app.asar 与 app.asar.unpacked，
 *      替换成功即自动重启新版
 *
 * 本模块不直接依赖 electron（网络下载在 updater.ts 完成），纯 Node API + 惰性依赖
 * （@electron/asar / tar），核心校验逻辑可被 vitest 直接单测。
 */

/** 增量包内 manifest.json 结构（v1） */
export interface DeltaManifest {
  format: 1;
  /** 基准版本（须等于客户端当前版本） */
  from: string;
  /** 目标版本 */
  to: string;
  /**
   * 官方构建中全部 unpacked 文件路径（相对应用内容树，'/' 分隔）。
   * 客户端重建 app.asar 时按此列表逐文件打 unpacked 标记——不用 glob：
   * @electron/asar 的 unpack glob 在 Windows 上因内部 path.relative 产生反斜杠而失效，
   * 与 electron-builder 一样改用显式标记（createPackageFromStreams）。
   */
  unpacked: string[];
  /**
   * 变化/新增文件。path 为相对应用内容树的路径（'/' 分隔）：
   * - asar 条目与 app.asar.unpacked 文件：直接相对路径，如 out/main/index.js；
   * - resources 根目录文件（不入 asar）：root/ 前缀，如 root/icon.png。
   */
  files: DeltaFileEntry[];
  /** 已删除文件（同上路径规则） */
  removed: string[];
}

export interface DeltaFileEntry {
  path: string;
  sha512: string;
  size: number;
}

/** root/ 前缀：表示 resources 根目录文件（extraResources 等，不在 asar 内） */
export const ROOT_PREFIX = 'root/';

/** 单文件解包上限（防御损坏/恶意包撑爆磁盘） */
const MAX_ENTRY_SIZE = 200 * 1024 * 1024;
/** 解包总体积上限 */
const MAX_TOTAL_BYTES = 6 * 1024 * 1024 * 1024;
/** manifest 条目总数上限（防超大清单） */
const MAX_ENTRY_COUNT = 200_000;

/* ───────────────────────── 路径安全（安全底线，防路径穿越） ───────────────────────── */

/**
 * 校验增量包内的相对路径。
 * 拒绝：绝对路径、盘符、反斜杠（Windows 穿越）、.. 越界、空段、空串。
 * 返回原样 '/' 分隔路径（消费侧按平台转换）。
 */
export function assertSafeRelPath(p: unknown, what = '路径'): string {
  if (typeof p !== 'string' || !p) throw new Error(`${what}不合法（空）`);
  if (p.length > 512) throw new Error(`${what}不合法（过长）`);
  if (p.includes('\\')) throw new Error(`${what}不合法（含反斜杠）`);
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) throw new Error(`${what}不合法（绝对路径）`);
  const segments = p.split('/');
  if (segments.some((s) => s === '..' || s === '' || s === '.')) {
    throw new Error(`${what}不合法（越界或空段）`);
  }
  return p;
}

/** '/' 分隔的相对路径 → 平台本地路径（先经 assertSafeRelPath 校验） */
export function toLocalPath(relPath: string): string {
  return assertSafeRelPath(relPath).split('/').join(sep);
}

/* ───────────────────────── manifest 校验 ───────────────────────── */

function assertSha512(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length < 32) throw new Error(`${what} sha512 缺失或非法`);
  return value;
}

/**
 * 校验增量包 manifest（结构 + 版本匹配 + 全部路径安全）。
 * 客户端在解包后、应用前调用；任何不合法直接抛错（拒绝应用）。
 */
export function validateDeltaManifest(
  raw: unknown,
  expectedFrom: string,
  expectedTo: string
): DeltaManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('增量包清单格式不正确');
  }
  const m = raw as Record<string, unknown>;
  if (m.format !== 1) throw new Error('增量包清单版本不支持');
  if (m.from !== expectedFrom) {
    throw new Error(`增量包基准版本不匹配（期望 ${expectedFrom}，实际 ${String(m.from)}）`);
  }
  if (m.to !== expectedTo) {
    throw new Error(`增量包目标版本不匹配（期望 ${expectedTo}，实际 ${String(m.to)}）`);
  }
  const unpackedRaw = m.unpacked;
  if (!Array.isArray(unpackedRaw) || unpackedRaw.length > MAX_ENTRY_COUNT) {
    throw new Error('增量包清单 unpacked 不合法');
  }
  const unpacked = unpackedRaw.map((p) => assertSafeRelPath(p, 'unpacked 文件'));
  const filesRaw = m.files;
  if (!Array.isArray(filesRaw) || filesRaw.length > MAX_ENTRY_COUNT) {
    throw new Error('增量包清单 files 不合法');
  }
  const files: DeltaFileEntry[] = filesRaw.map((it) => {
    if (!it || typeof it !== 'object') throw new Error('增量包清单 files 项不合法');
    const f = it as Record<string, unknown>;
    const path = assertSafeRelPath(f.path, '增量文件');
    const sha512 = assertSha512(f.sha512, `增量文件 ${path}`);
    if (!Number.isFinite(f.size) || (f.size as number) < 0) {
      throw new Error(`增量文件 ${path} size 不合法`);
    }
    return { path, sha512, size: Math.round(f.size as number) };
  });
  const removedRaw = m.removed;
  if (!Array.isArray(removedRaw) || removedRaw.length > MAX_ENTRY_COUNT) {
    throw new Error('增量包清单 removed 不合法');
  }
  const removed = removedRaw.map((p) => assertSafeRelPath(p, '删除文件'));
  // 同一路径不得既变化又删除（歧义）
  const changedSet = new Set(files.map((f) => f.path));
  if (removed.some((p) => changedSet.has(p))) {
    throw new Error('增量包清单存在同一路径既变化又删除');
  }
  return {
    format: 1,
    from: expectedFrom,
    to: expectedTo,
    unpacked,
    files,
    removed
  };
}

/* ───────────────────────── sha512 ───────────────────────── */

export function hashFileSha512(filePath: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('end', () => {
      hash.end();
      resolveHash(hash.digest('base64'));
    });
    stream.pipe(hash, { end: false });
  });
}

/* ───────────────────────── 解包（tar.gz，含路径穿越与体积防御） ───────────────────────── */

/**
 * 解包增量包到 stagingDir。逐条目校验：
 * - 路径必须通过 assertSafeRelPath（穿越/绝对/反斜杠直接拒绝并中止）
 * - 单文件大小 / 总体积设上限（防 zip-bomb / 损坏包）
 * 返回解出的 manifest（已校验 from/to 与全部路径）。
 */
export async function extractDeltaPack(
  packPath: string,
  stagingDir: string,
  expectedFrom: string,
  expectedTo: string
): Promise<DeltaManifest> {
  const tar = lazyRequire<typeof import('tar')>('tar');
  await mkdir(stagingDir, { recursive: true });
  let totalBytes = 0;

  await (tar.x as unknown as (options: Record<string, unknown>) => Promise<void>)({
    file: packPath,
    cwd: stagingDir,
    onentry: (entry: { path: string; size: number }) => {
      const rel = entry.path.replace(/^\.\//, '').replace(/\/$/, '');
      assertSafeRelPath(rel, '增量包条目');
      totalBytes += entry.size;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('增量包解包体积超限');
      if (entry.size > MAX_ENTRY_SIZE) throw new Error(`增量包条目过大：${rel}`);
    }
  });

  const manifestFile = join(stagingDir, 'manifest.json');
  let manifestText: string;
  try {
    manifestText = await readFile(manifestFile, 'utf-8');
  } catch {
    throw new Error('增量包缺少 manifest.json');
  }
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(manifestText);
  } catch {
    throw new Error('增量包 manifest.json 不是合法 JSON');
  }
  return validateDeltaManifest(manifestRaw, expectedFrom, expectedTo);
}

/* ───────────────────────── asar 重建 ───────────────────────── */

/**
 * 以本地旧 app.asar 为基线重建新版：
 * 1. extractAll 解出旧 asar 全部条目（unpacked 条目自动从 `app.asar.unpacked` 读取）
 * 2. 覆盖变化条目、删除移除条目（逐文件 sha512 校验）
 * 3. createPackageFromStreams 重新打包：按 manifest.unpacked 逐文件打 unpacked 标记
 *    （不用 unpack glob——@electron/asar 的 glob 在 Windows 上因内部 path.relative
 *    产生反斜杠而失效，与 electron-builder 一致走显式标记）
 * 4. 后校验：变化条目逐条 sha512 + package.json 版本号
 *
 * 返回 { asarPath, unpackedPath }：新版 asar 与 unpacked 目录（尚未替换到安装目录）。
 */
export async function rebuildAppAsar(
  oldAsarPath: string,
  stagingDir: string,
  manifest: DeltaManifest,
  onStage?: (stage: string, percent: number) => void
): Promise<{ asarPath: string; unpackedPath: string }> {
  const asar = lazyRequire<typeof import('@electron/asar')>('@electron/asar');
  const extractDir = join(stagingDir, 'old-extract');
  const newAsarPath = join(stagingDir, 'app.asar.new');
  const newUnpackedPath = `${newAsarPath}.unpacked`;
  const deltaFilesDir = join(stagingDir, 'files');

  onStage?.('正在读取本地旧版本文件…', 5);
  await rm(extractDir, { recursive: true, force: true });
  // extractAll：unpacked 条目自动从 `${oldAsarPath}.unpacked` 读取（本地已安装即存在）
  await asar.extractAll(oldAsarPath, extractDir);

  onStage?.('正在应用变化文件…', 35);
  for (const file of manifest.files) {
    if (file.path.startsWith(ROOT_PREFIX)) continue; // 根文件不入 asar，走替换计划
    const staged = join(deltaFilesDir, toLocalPath(file.path));
    const target = join(extractDir, toLocalPath(file.path));
    const stagedStat = await stat(staged).catch(() => null);
    if (!stagedStat || stagedStat.size !== file.size) {
      throw new Error(`增量文件大小不符：${file.path}`);
    }
    const stagedHash = await hashFileSha512(staged);
    if (stagedHash !== file.sha512) throw new Error(`增量文件校验失败：${file.path}`);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(staged, target);
  }
  for (const rel of manifest.removed) {
    if (rel.startsWith(ROOT_PREFIX)) continue;
    await rm(join(extractDir, toLocalPath(rel)), { recursive: true, force: true });
  }

  onStage?.('正在组装新版本文件…', 70);
  await rm(newAsarPath, { recursive: true, force: true });
  await rm(newUnpackedPath, { recursive: true, force: true });
  // unpacked 集合用 '/' 分隔路径（与目录树 rel 一致），避免 Windows 分隔符错配
  await packTreeWithUnpacked(extractDir, newAsarPath, new Set(manifest.unpacked));

  onStage?.('正在校验新版本文件…', 90);
  // 后校验：每个变化条目从新 asar（含 unpacked 目录）读回并比对 sha512
  for (const file of manifest.files) {
    if (file.path.startsWith(ROOT_PREFIX)) continue;
    const content = await asar.extractFile(newAsarPath, toLocalPath(file.path));
    if (content.length !== file.size) {
      throw new Error(`重建后条目大小不符：${file.path}`);
    }
    const hash = createHash('sha512').update(content).digest('base64');
    if (hash !== file.sha512) throw new Error(`重建后条目校验失败：${file.path}`);
  }
  // package.json 版本号必须等于目标版本（防重建出错误版本）
  const pkgText = (await asar.extractFile(newAsarPath, 'package.json')).toString('utf-8');
  let pkgVersion: unknown;
  try {
    pkgVersion = (JSON.parse(pkgText) as { version?: unknown }).version;
  } catch {
    throw new Error('重建后 package.json 无法解析');
  }
  if (pkgVersion !== manifest.to) {
    throw new Error(`重建后版本号不匹配（${String(pkgVersion)} ≠ ${manifest.to}）`);
  }

  onStage?.('新版本文件组装完成', 100);
  return { asarPath: newAsarPath, unpackedPath: newUnpackedPath };
}

/**
 * 将目录树打包为 asar（createPackageFromStreams）：
 * - 文件按 unpackedSet（平台本地路径）逐文件打 unpacked 标记；
 * - 目录按「子树内是否有 unpacked 文件」打标记（与官方构建的父目录传播规则一致）；
 * - 符号链接按普通文件处理（Windows 下 extractAll 已扁平化，其余平台罕见）。
 */
async function packTreeWithUnpacked(
  root: string,
  dest: string,
  unpackedSet: Set<string>
): Promise<void> {
  const asar = lazyRequire<typeof import('@electron/asar')>('@electron/asar');
  const tree: Array<{ rel: string; abs: string; isDir: boolean }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        tree.push({ rel, abs, isDir: true });
        await walk(abs, rel);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        tree.push({ rel, abs, isDir: false });
      }
    }
  };
  await walk(root, '');

  // 目录 unpacked 标记：子树内含 unpacked 文件则标记（官方 header 的父目录传播规则）
  const dirUnpacked = new Set<string>();
  for (const item of tree) {
    if (!item.isDir && unpackedSet.has(item.rel)) {
      let prefix = item.rel;
      while (prefix.includes('/')) {
        prefix = prefix.slice(0, prefix.lastIndexOf('/'));
        dirUnpacked.add(prefix);
      }
    }
  }

  type AsarStream = {
    path: string;
    type: 'directory' | 'file';
    unpacked: boolean;
    stat?: { mode: number; size: number };
    streamGenerator?: () => NodeJS.ReadableStream;
  };
  const streams: AsarStream[] = [];
  for (const item of tree) {
    if (item.isDir) {
      streams.push({ path: item.rel, type: 'directory', unpacked: dirUnpacked.has(item.rel) });
    } else {
      const s = await stat(item.abs);
      streams.push({
        path: item.rel,
        type: 'file',
        unpacked: unpackedSet.has(item.rel),
        stat: { mode: s.mode, size: s.size },
        streamGenerator: () => createReadStream(item.abs)
      });
    }
  }
  await asar.createPackageFromStreams(
    dest,
    streams as Parameters<typeof asar.createPackageFromStreams>[1]
  );
}

/* ───────────────────────── 替换计划 ───────────────────────── */

/** 单条替换操作（引导脚本执行，含 sha512 前置校验） */
export interface ApplyOp {
  /** 安装目录中的目标绝对路径 */
  target: string;
  /** 已暂存的新文件/目录（引导脚本先校验 sha512 再替换） */
  staged: string;
  /** 目标为目录（app.asar.unpacked 整体替换） */
  isDir?: boolean;
  /** 目标为文件时必填 */
  sha512?: string;
}

/** 校验目标路径必须位于 resources 目录内（防 manifest 越权写任意路径） */
function assertInsideDir(resourcesDir: string, target: string): string {
  const root = resolve(resourcesDir);
  const resolved = resolve(target);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new Error(`替换目标越界：${target}`);
  }
  return resolved;
}

/**
 * 生成替换计划（应用阶段前调用）：
 * - resources/app.asar ← 重建的新 asar
 * - resources/app.asar.unpacked ← 重建的新 unpacked 目录（整体替换）
 * - resources/<root 文件> ← 增量包内 root/ 前缀文件的暂存副本
 * 全部目标强制校验位于 resources 目录内。
 */
export async function buildApplyPlan(
  resourcesDir: string,
  stagingDir: string,
  manifest: DeltaManifest,
  rebuilt: { asarPath: string; unpackedPath: string }
): Promise<ApplyOp[]> {
  const ops: ApplyOp[] = [];

  // unpacked 目录整体替换（新 asar 的 unpacked 集合可能与旧不同，整目录替换最稳妥）
  ops.push({
    target: assertInsideDir(resourcesDir, join(resourcesDir, 'app.asar.unpacked')),
    staged: rebuilt.unpackedPath,
    isDir: true
  });
  ops.push({
    target: assertInsideDir(resourcesDir, join(resourcesDir, 'app.asar')),
    staged: rebuilt.asarPath,
    sha512: await hashFileSha512(rebuilt.asarPath)
  });
  // root/ 前缀文件：直接替换 resources 根下对应文件
  const deltaFilesDir = join(stagingDir, 'files');
  for (const file of manifest.files) {
    if (!file.path.startsWith(ROOT_PREFIX)) continue;
    const rel = file.path.slice(ROOT_PREFIX.length);
    const target = assertInsideDir(resourcesDir, join(resourcesDir, toLocalPath(rel)));
    const staged = join(deltaFilesDir, toLocalPath(file.path));
    const stagedHash = await hashFileSha512(staged);
    if (stagedHash !== file.sha512) throw new Error(`根文件校验失败：${file.path}`);
    ops.push({ target, staged, sha512: stagedHash });
  }
  return ops;
}

/** 探测目录是否可写（增量自更新要求能改写安装目录；不可写则回退完整安装包） */
export async function probeWritable(dir: string): Promise<boolean> {
  const probe = join(dir, `.yolen-write-probe-${process.pid}`);
  try {
    await writeFile(probe, 'probe', { flag: 'wx' });
    await rm(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/* ───────────────────────── 引导脚本（apply.ps1） ───────────────────────── */

/**
 * 生成引导脚本（apply.ps1）。流程：
 * 1. 等待主进程（YoLen.exe）退出（最长 45s）
 * 2. 前置校验所有暂存文件 sha512（任一不符即中止，不动安装目录）
 * 3. 逐条替换：目标 → .yolen.bak，暂存 → 目标；失败则回滚已应用项
 * 4. 清理 .bak 与 apply.json，启动新版
 * 全程写日志到 userData/updates/apply.log 便于排障。
 */
export function buildApplyScriptContent(): string {
  return String.raw`$ErrorActionPreference = 'Stop'
$cfgPath = $env:YOLEN_APPLY_JSON
if (-not $cfgPath) { exit 10 }
$cfg = Get-Content -Raw -LiteralPath $cfgPath | ConvertFrom-Json
$log = [string]$cfg.logFile
function Log($m) {
  try { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) } catch {}
}
Log 'bootstrapper start'
$procName = [IO.Path]::GetFileNameWithoutExtension($cfg.relaunch)
$deadline = (Get-Date).AddSeconds(45)
while (Get-Process -Name $procName -ErrorAction SilentlyContinue) {
  if ((Get-Date) -gt $deadline) { Log 'app did not exit in time, abort'; exit 1 }
  Start-Sleep -Milliseconds 400
}
Log 'app exited, verifying staged files'
foreach ($op in $cfg.ops) {
  if (-not (Test-Path -LiteralPath $op.staged)) { Log ("missing staged: " + $op.staged); exit 2 }
  if ($op.sha512) {
    # Get-FileHash 输出 hex，apply.json 存 base64（与 version.json / manifest 一致），转 base64 再比对
    $hex = (Get-FileHash -LiteralPath $op.staged -Algorithm SHA512).Hash
    $bytes = [byte[]]::new($hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
      $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16)
    }
    $h = [Convert]::ToBase64String($bytes)
    $expected = [string]$op.sha512
    if ($h -ne $expected) { Log ("sha512 mismatch: " + $op.staged); exit 3 }
  }
}
Log 'staged files verified, applying'
$applied = New-Object System.Collections.ArrayList
try {
  foreach ($op in $cfg.ops) {
    $target = [string]$op.target
    $bak = $target + '.yolen.bak'
    if (Test-Path -LiteralPath $target) {
      if (Test-Path -LiteralPath $bak) { Remove-Item -LiteralPath $bak -Recurse -Force }
      Move-Item -LiteralPath $target -Destination $bak -Force
    }
    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Move-Item -LiteralPath $op.staged -Destination $target -Force
    [void]$applied.Add($target)
    Log ("applied: " + $target)
  }
} catch {
  Log ("apply failed: " + $_.Exception.Message)
  for ($i = $applied.Count - 1; $i -ge 0; $i--) {
    $t = [string]$applied[$i]
    $bak = $t + '.yolen.bak'
    if (Test-Path -LiteralPath $bak) {
      if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Recurse -Force }
      Move-Item -LiteralPath $bak -Destination $t -Force
      Log ("rollback: " + $t)
    }
  }
  exit 4
}
foreach ($op in $cfg.ops) {
  $bak = ([string]$op.target) + '.yolen.bak'
  if (Test-Path -LiteralPath $bak) { Remove-Item -LiteralPath $bak -Recurse -Force }
}
Remove-Item -LiteralPath $cfgPath -Force -ErrorAction SilentlyContinue
Log 'update applied, relaunching'
Start-Process -FilePath $cfg.relaunch
exit 0
`;
}

/**
 * 写入替换任务描述（apply.json）与引导脚本（apply.ps1）。
 * 返回 { applyJsonPath, scriptPath }。
 */
export async function writeApplyPayload(
  workDir: string,
  payload: {
    relaunch: string;
    logFile: string;
    ops: ApplyOp[];
  }
): Promise<{ applyJsonPath: string; scriptPath: string }> {
  const applyJsonPath = join(workDir, 'apply.json');
  const scriptPath = join(workDir, 'apply.ps1');
  await mkdir(workDir, { recursive: true });
  await writeFile(applyJsonPath, JSON.stringify(payload), 'utf-8');
  await writeFile(scriptPath, buildApplyScriptContent(), 'utf-8');
  return { applyJsonPath, scriptPath };
}

/** 校验 version.json 的 delta 字段（容错：字段缺失/非法 → null） */
export function parseDeltaFromManifest(raw: unknown): UpdateDeltaInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.from !== 'string' || !d.from) return null;
  if (typeof d.url !== 'string' || !/^https?:\/\//.test(d.url)) return null;
  if (typeof d.sha512 !== 'string' || d.sha512.length < 32) return null;
  if (!Number.isFinite(d.size) || (d.size as number) < 0) return null;
  return { from: d.from, url: d.url, sha512: d.sha512, size: Math.round(d.size as number) };
}
