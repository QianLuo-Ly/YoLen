import { app, net, shell, type BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'path';
import { lazyRequire } from '../../lazyRequire';
import { messageOf } from '@shared/utils';
import { assertSafeRequestUrl } from '../trust';
import {
  buildApplyPlan,
  extractDeltaPack,
  parseDeltaFromManifest,
  probeWritable,
  rebuildAppAsar,
  writeApplyPayload,
  type DeltaManifest
} from '../../updater/delta';
import {
  IpcChannels,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type UpdateDownloadResult
} from '@shared/types';

/**
 * 更新清单地址：Gitee 公开仓库根目录 version.json 的 raw 直链。
 * 仓库：https://gitee.com/YoLen_Ly/yolen（公开，默认分支 master）
 *
 * version.json 是【检查更新 + 下载更新】的单一事实源：
 *   {
 *     "version": "1.7.1",
 *     "notes": "更新说明",
 *     "url": "完整安装包直链",
 *     "sha512": "安装包 base64 校验值",
 *     "delta": { "from": "1.7.0", "url": "增量包直链", "sha512": "...", "size": 12345 }
 *   }
 *
 * 更新策略（增量优先 + 全量兜底）：
 * - 增量（内容级增量，自更新）：version.json 的 delta.from === 当前版本时，
 *   下载只含变化文件的增量包（tar.gz，几 MB~十几 MB），以本地已安装的 app.asar
 *   为基线重建新版本并替换，重启生效——不依赖服务器 Range，Gitee 可用。
 *   为什么不用 electron-updater 差量：Gitee 免费版附件 CDN 不支持 HTTP Range
 *   （实测 Range 请求返回 200 全量），electron-updater 的 blockmap 差量必然失败，
 *   每次都会回退全量 90MB（详见 src/main/updater/delta.ts）。
 * - 全量兜底：无可用增量包（跨版本升级 / delta 未配置 / 首次发布无上一版本 manifest）
 *   或增量应用失败时，流式下载完整安装包并走 NSIS 安装流程。
 *
 * 发版流程（已装旧版软件即可检查到新版本）：
 *   1. 改 package.json 版本号 + 更新 CHANGELOG.md
 *   2. npm run build:win（生成 dist/YoLen-{version}-setup.exe、.blockmap 与 win-unpacked）
 *   3. node scripts/release.mjs --notes "..."（生成 version.json / latest.yml /
 *      updates/manifest-{version}.json / 增量包 delta-{prev}-to-{version}.tar.gz）
 *   4. 上传安装包、.blockmap、增量包到 Gitee Release（tag=v{version}）
 *   5. git push 仓库（version.json 生效 → 已装软件点击检查更新即可发现新版本）
 */

/** 延迟加载 semver（版本比对首次用到时才 require，不随主进程启动加载） */
function loadSemver(): typeof import('semver') {
  return lazyRequire<typeof import('semver')>('semver');
}

const UPDATE_MANIFEST_URL = 'https://gitee.com/YoLen_Ly/yolen/raw/master/version.json';
/** 默认发布页：从清单地址推导 Gitee releases 页（version.json 未提供 url 时兜底） */
const DEFAULT_RELEASE_PAGE = UPDATE_MANIFEST_URL.replace(
  /\/raw\/[^/]+\/version\.json$/,
  '/releases'
);
/** 检查超时：10 秒（启动静默检查不阻塞、失败自动降级） */
const CHECK_TIMEOUT_MS = 10_000;
/** 整包下载总超时：30 分钟（Gitee 附件直链，安装包 90MB 级，网络差时留足余量） */
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
/** 整包下载空闲超时：5 分钟无数据到达视为网络挂起（优于总超时：慢速下载不误杀） */
const IDLE_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
/** 增量包下载总超时：15 分钟（增量包远小于安装包，余量足够） */
const DELTA_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/** version.json 结构（字段容错：version 必填合法 semver，其余可选） */
interface VersionManifest {
  version?: unknown;
  notes?: unknown;
  url?: unknown;
  sha512?: unknown;
  delta?: unknown;
}

type ManifestResult = { ok: true; manifest: VersionManifest } | { ok: false; error: string };

/**
 * 拉取版本清单（带 cache-busting 防 Gitee CDN 缓存旧内容）。
 * 返回 { ok: true, manifest } 或 { ok: false, error }；不抛异常。
 */
async function fetchVersionManifest(): Promise<ManifestResult> {
  try {
    const response = await net.fetch(`${UPDATE_MANIFEST_URL}?t=${Date.now()}`, {
      // 显式禁缓存：Gitee raw 直链有 CDN 缓存，刚 push 的新清单可能被旧内容命中
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    if (!response.ok) {
      return { ok: false, error: `版本服务器响应异常（HTTP ${response.status}）` };
    }
    const manifest = (await response.json()) as VersionManifest;
    if (typeof manifest.version !== 'string' || !loadSemver().valid(manifest.version.trim())) {
      return { ok: false, error: '版本清单格式不正确（缺少合法的 version 字段）' };
    }
    return { ok: true, manifest };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 打开更新下载页（系统默认浏览器）。
 * 仅允许 http/https 目标，防渲染层被攻陷后借 openExternal 打开任意协议
 * （file://、smb:// 等）造成危害。
 */
export function openUpdatePage(url: string): Promise<void> {
  const safeUrl = assertSafeRequestUrl(url, 'http');
  return shell.openExternal(safeUrl);
}

/**
 * 检查更新。
 * 主路径：拉取 version.json 比对（仓库文件，改版本号 + push 即生效，已装软件立即可检查到）。
 * hasUpdate=true 且 delta.from === currentVersion 时，下载可走内容级增量（result.delta）。
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  const fetched = await fetchVersionManifest();
  if (fetched.ok) {
    const { version, notes, url, delta } = fetched.manifest;
    const latestVersion = (version as string).trim();
    const hasUpdate = loadSemver().gt(latestVersion, currentVersion);
    return {
      ok: true,
      hasUpdate,
      currentVersion,
      // 无更新时 latestVersion 规整为当前版本：远端清单可能落后于本地（未发布构建），
      // 避免把比当前更低的版本号展示为「已是最新版本 vX.X.X」造成误导
      latestVersion: hasUpdate ? latestVersion : currentVersion,
      notes: typeof notes === 'string' ? notes : undefined,
      url: typeof url === 'string' && url ? url : DEFAULT_RELEASE_PAGE,
      // 仅当有更新时携带 delta（无更新时置空，避免误导「可增量」）
      delta: hasUpdate ? parseDeltaFromManifest(delta) : null
    };
  }
  return {
    ok: false,
    hasUpdate: false,
    currentVersion,
    latestVersion: '',
    error: fetched.error
  };
}

/** 本次会话已下载的完整安装包路径（installUpdate 白名单：只认主进程自己下载的产物） */
let downloadedInstaller: string | null = null;
/** 本次会话已下载并解包校验的增量更新（installUpdate 走自更新替换流程） */
let stagedDelta: { manifest: DeltaManifest; stagingDir: string; latestVersion: string } | null =
  null;
/** 正在下载标记：防重复点击并发下载 */
let downloading = false;

/** 向发起下载的窗口推送进度事件 */
function emitProgress(win: BrowserWindow | null, payload: UpdateDownloadProgress): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, payload);
  }
}

/**
 * 流式下载到文件 + sha512 校验（delta 与全量共用）。
 * - 双超时：总超时兜底 + 空闲超时（每收到数据重置，慢速下载不误杀）
 * - 完成后校验 sha512（必填）与实际字节数（期望 size 已知时）
 * 失败时清理半成品文件并抛错。
 */
async function streamDownloadToFile(
  url: string,
  targetPath: string,
  expectedSha512: string,
  expectedSize: number | null,
  win: BrowserWindow | null,
  mode: UpdateDownloadProgress['mode'],
  timeoutMs: number
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  await rm(targetPath, { force: true });

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const totalTimer = setTimeout(abort, timeoutMs);
  let idleTimer: NodeJS.Timeout | null = null;
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(abort, IDLE_DOWNLOAD_TIMEOUT_MS);
  };
  armIdle();
  try {
    const response = await net.fetch(url, { signal: controller.signal });
    if (!response.ok || !response.body) {
      throw new Error(`下载失败：HTTP ${response.status}`);
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0);
    const total = expectedSize ?? contentLength;
    const reader = response.body.getReader();
    const file = await open(targetPath, 'w');
    let received = 0;
    // 进度推送节流：每 chunk 一条 IPC 属于高频小事件，≥100ms 才发一次（§5.5 IPC 聚合）
    let lastEmitAt = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await file.write(value);
        received += value.length;
        armIdle(); // 收到数据：重置空闲超时
        const now = Date.now();
        if (now - lastEmitAt >= 100) {
          lastEmitAt = now;
          emitProgress(win, {
            status: 'downloading',
            mode,
            received,
            total,
            percent: total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0
          });
        }
      }
      await file.close();
    } catch (error) {
      await file.close().catch(() => {});
      // 中断/异常：清理半成品文件，避免下次下载被残留文件干扰
      await rm(targetPath, { force: true }).catch(() => {});
      throw error;
    }

    // 字节数校验：期望值已知时实际字节必须一致（防静默截断）
    if (expectedSize !== null && received !== expectedSize) {
      await rm(targetPath, { force: true }).catch(() => {});
      throw new Error(`下载不完整（已接收 ${received} / ${expectedSize} 字节），已删除，请重试`);
    }
    // 完整性校验：sha512 必须匹配（下载物唯一信任锚）
    const digest = createHash('sha512').update(await readFile(targetPath)).digest('base64');
    if (digest !== expectedSha512) {
      await rm(targetPath, { force: true }).catch(() => {});
      throw new Error('下载内容完整性校验失败（sha512 不匹配），已删除，请重试');
    }
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

/** 清理陈旧的更新暂存物（仅保留当前目标版本的 staged 目录与增量包） */
async function cleanupStaleUpdateArtifacts(keepVersion: string): Promise<void> {
  try {
    const updatesDir = join(app.getPath('userData'), 'updates');
    const entries = await readdir(updatesDir);
    await Promise.all(
      entries.map(async (name) => {
        const isStaleStaging = name.startsWith('staged-') && !name.endsWith(`-${keepVersion}`);
        const isStalePack =
          name.startsWith('delta-') && name.endsWith('.tar.gz') && !name.includes(`to-${keepVersion}`);
        if (!isStaleStaging && !isStalePack) return;
        await rm(join(updatesDir, name), { recursive: true, force: true }).catch(() => {});
      })
    );
  } catch {
    // 目录不存在/无权限：忽略
  }
}

/** 启动时清理上一次未完成的自更新残留（apply.json / apply.ps1 / .yolen.bak） */
export async function cleanupAbortedUpdate(): Promise<void> {
  try {
    const updatesDir = join(app.getPath('userData'), 'updates');
    const entries = await readdir(updatesDir).catch(() => [] as string[]);
    await Promise.all(
      entries.map(async (name) => {
        if (name === 'apply.json' || name === 'apply.ps1' || name.endsWith('.yolen.bak')) {
          console.warn(`[updater] 清理未完成更新的残留：${name}`);
          await rm(join(updatesDir, name), { recursive: true, force: true }).catch(() => {});
        }
      })
    );
  } catch {
    // 忽略
  }
}

/**
 * 下载新版本。
 * 增量优先：delta.from === 当前版本 → 下载增量包（tar.gz）并解包校验；
 * 全量兜底：无可用增量包 → 流式下载完整安装包（进度推送）。
 * 检查与下载共用 version.json 作为单一事实源。
 * 任何失败都会推送 error 事件，不抛异常。
 */
export async function downloadUpdate(win: BrowserWindow): Promise<UpdateDownloadResult> {
  if (downloading) {
    return { ok: false, error: '已有下载任务进行中，请稍候' };
  }
  downloading = true;
  // 当前尝试的下载方式（错误事件按此标注）
  let attemptedMode: UpdateDownloadProgress['mode'] = 'delta';
  try {
    const fetched = await fetchVersionManifest();
    if (!fetched.ok) throw new Error(fetched.error);
    const { version, url, delta } = fetched.manifest;
    const latestVersion = (version as string).trim();
    const currentVersion = app.getVersion();
    // 下载前校验：清单版本必须高于当前版本（防对「已是最新」状态误点下载/清单回退时下载旧包）
    if (!loadSemver().gt(latestVersion, currentVersion)) {
      throw new Error(`当前已是最新版本（v${currentVersion}），无需下载`);
    }

    // ── 增量优先（内容级增量，自更新）──
    const deltaInfo = parseDeltaFromManifest(delta);
    // 增量可用性：清单提供 delta 且基准版本=当前版本 + 打包环境 + 安装目录可写
    // （Program Files 全机器安装无写权限，回退完整安装包——安装器自带提权流程）
    const resourcesDir = dirname(app.getAppPath());
    const deltaUsable =
      deltaInfo != null &&
      deltaInfo.from === currentVersion &&
      app.isPackaged &&
      (await probeWritable(resourcesDir));
    if (deltaInfo && !deltaUsable) {
      const reason = !app.isPackaged
        ? 'dev 环境'
        : deltaInfo.from !== currentVersion
          ? `增量基准 ${deltaInfo.from} ≠ 当前版本 ${currentVersion}（跨版本升级）`
          : '安装目录不可写（可能为全机器安装）';
      console.warn(`[updater] 增量不可用：${reason}，回退完整安装包下载`);
    }
    if (deltaUsable) {
      attemptedMode = 'delta';
      const updatesDir = join(app.getPath('userData'), 'updates');
      await cleanupStaleUpdateArtifacts(latestVersion);
      const packPath = join(updatesDir, `delta-${deltaInfo.from}-to-${latestVersion}.tar.gz`);
      const stagingDir = join(updatesDir, `staged-${latestVersion}`);
      await rm(stagingDir, { recursive: true, force: true });

      const safeUrl = assertSafeRequestUrl(deltaInfo.url, 'http');
      await streamDownloadToFile(
        safeUrl,
        packPath,
        deltaInfo.sha512,
        deltaInfo.size,
        win,
        'delta',
        DELTA_DOWNLOAD_TIMEOUT_MS
      );
      // 解包 + manifest 校验（from/to 必须与清单一致，路径防穿越）
      const manifest = await extractDeltaPack(packPath, stagingDir, currentVersion, latestVersion);
      stagedDelta = { manifest, stagingDir, latestVersion };
      downloadedInstaller = null; // 本次走增量，旧的整包状态清空
      const fileStat = await stat(packPath);
      emitProgress(win, {
        status: 'done',
        mode: 'delta',
        received: fileStat.size,
        total: fileStat.size,
        percent: 100,
        path: packPath
      });
      return { ok: true };
    }

    // ── 全量兜底（完整安装包，NSIS 安装流程）──
    attemptedMode = 'full';
    if (typeof url !== 'string' || !url) throw new Error('版本清单缺少下载地址');
    const safeUrl = assertSafeRequestUrl(url, 'http');
    // 下载到 userData/updates/（安装包统一管理，覆盖式下载先清残留）
    const targetPath = join(app.getPath('userData'), 'updates', `YoLen-${latestVersion}-setup.exe`);
    if (typeof fetched.manifest.sha512 !== 'string' || !fetched.manifest.sha512) {
      throw new Error('版本清单缺少 sha512 完整性信息，已拒绝下载（来源不可信）');
    }
    await streamDownloadToFile(
      safeUrl,
      targetPath,
      fetched.manifest.sha512,
      null,
      win,
      'full',
      DOWNLOAD_TIMEOUT_MS
    );

    downloadedInstaller = targetPath;
    stagedDelta = null;
    const fileStat = await stat(targetPath);
    emitProgress(win, {
      status: 'done',
      mode: 'full',
      received: fileStat.size,
      total: fileStat.size,
      percent: 100,
      path: targetPath
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitProgress(win, {
      status: 'error',
      mode: attemptedMode,
      received: 0,
      total: 0,
      percent: 0,
      error: message
    });
    return { ok: false, error: message };
  } finally {
    downloading = false;
  }
}

/**
 * 应用增量更新（自更新）：
 * 1. 安装目录写权限探测（Program Files 全机器安装无权限 → 提示回退完整安装包）
 * 2. 以本地 app.asar 为基线重建新版本（解包旧 asar → 覆盖变化 → 重新打包 → 逐条校验）
 * 3. 生成替换计划 + 引导脚本（apply.ps1），写入 apply.json
 * 4. 拉起引导脚本（detached、隐藏窗口），随后退出应用；
 *    引导脚本等本进程退出后原子替换 resources/app.asar 与 app.asar.unpacked，
 *    替换成功自动重启新版。
 */
async function applyStagedDelta(win: BrowserWindow | null): Promise<UpdateDownloadResult> {
  if (!stagedDelta) return { ok: false, error: '尚未下载增量更新包' };
  const { manifest, stagingDir } = stagedDelta;
  try {
    // 打包环境 app.getAppPath() 指向 resources/app.asar
    const appAsarPath = app.getAppPath();
    const resourcesDir = dirname(appAsarPath);

    if (!(await probeWritable(resourcesDir))) {
      throw new Error('安装目录无写入权限，请改用完整安装包更新（或以管理员身份运行）');
    }

    const emitApplying = (stage: string, percent: number): void => {
      emitProgress(win, {
        status: 'applying',
        mode: 'delta',
        received: 0,
        total: 0,
        percent,
        stage
      });
    };
    emitApplying('正在准备更新…', 0);

    // 重建新版本文件（耗时步骤，进度经事件推送）
    const rebuilt = await rebuildAppAsar(appAsarPath, stagingDir, manifest, emitApplying);
    const ops = await buildApplyPlan(resourcesDir, stagingDir, manifest, rebuilt);

    // 交接给引导脚本：等待本进程退出 → 校验暂存文件 → 替换 → 重启
    const updatesDir = join(app.getPath('userData'), 'updates');
    const { applyJsonPath, scriptPath } = await writeApplyPayload(updatesDir, {
      relaunch: process.execPath,
      logFile: join(updatesDir, 'apply.log'),
      ops
    });
    const { spawn } = await import('node:child_process');
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        scriptPath
      ],
      {
        // 任务描述经文件（apply.json）传递，避免命令行注入；脚本只读该文件
        env: { ...process.env, YOLEN_APPLY_JSON: applyJsonPath },
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }
    );
    child.unref();
    // 短暂缓冲后退出：引导脚本会等待本进程退出才开始替换
    setTimeout(() => app.quit(), 500);
    stagedDelta = null; // 已交接给引导脚本，防重复应用
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitProgress(win, {
      status: 'error',
      mode: 'delta',
      received: 0,
      total: 0,
      percent: 0,
      error: message
    });
    return { ok: false, error: message };
  }
}

/**
 * Authenticode 数字签名校验（Windows，完整安装包安装前调用）：
 * - 签名有效（Valid）：放行（持有有效证书的发布渠道）
 * - 未签名（NotSigned）：当前 B 档发布（无证书）的常态，放行但告警（信任锚退化为 sha512 完整性）
 * - 其余状态（HashMismatch / Invalid / UnknownError）：签名存在但不合法 → 拒绝安装
 * PowerShell 不可用 / 非 Windows：静默跳过（仅依赖 sha512，保持 B 档可用）。
 * 增量自更新无独立可执行产物（信任锚为 version.json 的增量包 sha512 + 逐条目校验）。
 */
async function verifyInstallerSignature(exePath: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  try {
    // 路径经环境变量传递，避免命令注入（安装包路径为主进程内部拼接，双保险）
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$s = Get-AuthenticodeSignature -FilePath $env:YOLEN_INSTALLER; $s.Status'
      ],
      {
        env: { ...process.env, YOLEN_INSTALLER: exePath },
        timeout: 15_000,
        windowsHide: true
      }
    );
    const status = stdout.trim();
    if (status === 'Valid') return;
    if (status === 'NotSigned') {
      console.warn('[updater] 安装包未签名（B 档发布），已按 sha512 完整性放行');
      return;
    }
    throw new Error(`安装包数字签名校验失败（${status || '未知状态'}），已拒绝安装`);
  } catch (error) {
    if (error instanceof Error && error.message.includes('数字签名校验失败')) throw error;
    // PowerShell 不可用等环境问题：回退为仅 sha512 校验（不阻断 B 档更新流程）
    console.warn('[updater] Authenticode 校验不可用，仅依赖 sha512 完整性:', messageOf(error));
  }
}

/**
 * 安装更新：
 * - 增量自更新：应用已下载的增量包（重建 → 替换 → 自动重启新版）；
 * - 完整安装包（B 档，无证书）：打开本次会话下载的安装包，并稍后退出应用。
 *   先启动安装器，再退出本进程：避免 YoLen.exe 被占用导致 NSIS 覆盖文件失败；
 *   NSIS 安装器默认 runAfterFinish=true，安装完成会自动运行新版。
 * 仅接受主进程 downloadUpdate 记录的路径/增量状态，渲染层无法指定任意路径（防滥用）。
 */
export async function installUpdate(win: BrowserWindow): Promise<UpdateDownloadResult> {
  if (stagedDelta) {
    return applyStagedDelta(win);
  }
  if (!downloadedInstaller) {
    return { ok: false, error: '尚未下载更新' };
  }
  try {
    // 独立信任锚：安装前 Authenticode 签名校验（无效签名拒绝，未签名 B 档放行）
    await verifyInstallerSignature(downloadedInstaller);
    const error = await shell.openPath(downloadedInstaller);
    if (error) return { ok: false, error };
    // 安装器进程已启动：短暂缓冲后退出应用（覆盖安装需要旧进程先退出）
    setTimeout(() => app.quit(), 800);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
