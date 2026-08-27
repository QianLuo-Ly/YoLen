import { app, net, shell, type BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'path';
import { lazyRequire } from '../../lazyRequire';
import type { ProgressInfo } from 'electron-updater';
import { messageOf } from '@shared/utils';
import { assertSafeRequestUrl } from '../trust';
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
 *   { "version": "1.4.4", "notes": "更新说明", "url": "安装包直链", "sha512": "base64 校验值（可选）" }
 *
 * 发版流程（已装旧版软件即可检查到新版本）：
 *   1. 改 package.json 版本号 + 更新 CHANGELOG.md
 *   2. npm run build:win（生成 dist/YoLen-{version}-setup.exe 与 .blockmap）
 *   3. node scripts/release.mjs --notes "..."（自动更新 version.json / latest.yml，含 sha512）
 *   4. 上传安装包与 .blockmap 到 Gitee Release（tag=v{version}）
 *   5. git push 仓库（version.json 生效 → 已装软件点击检查更新即可发现新版本）
 *
 * 注意：
 * - 检查更新只依赖 version.json（仓库文件，改版本号 + push 即生效）；
 *   不再依赖 electron-updater 的 latest.yml（那是构建产物，不重建永远是旧版本号）
 * - 请求带 cache-busting 参数与 no-cache 头，规避 Gitee CDN 对 raw 直链的缓存
 * - 仓库须保持公开（private 仓库 raw 下载需认证）
 */

/** 延迟加载 semver（版本比对首次用到时才 require，不随主进程启动加载） */
function loadSemver(): typeof import('semver') {
  return lazyRequire<typeof import('semver')>('semver');
}

/** 延迟加载 electron-updater（增量更新仅打包环境使用，不随主进程启动加载） */
function loadUpdater(): typeof import('electron-updater') {
  return lazyRequire<typeof import('electron-updater')>('electron-updater');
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

/** version.json 结构（字段容错：version 必填合法 semver，其余可选） */
interface VersionManifest {
  version?: unknown;
  notes?: unknown;
  url?: unknown;
  sha512?: unknown;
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
 * 增量更新（electron-updater）：仅作为 version.json 拉取失败时的兜底检查路径。
 * - 打包环境读 app-update.yml（electron-builder 由 publish 配置生成）→ Gitee updates/latest.yml；
 * - dev 环境无 app-update.yml，该路径直接跳过。
 */
function initAutoUpdater(): void {
  const { autoUpdater } = loadUpdater();
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  // electron-updater 内部失败会 emit('error')：Node EventEmitter 的 'error' 事件若无监听器会抛异常，
  // 必须主动监听（失败已由 promise 拒绝路径处理，这里只记日志防进程异常）。
  // listenerCount 防重复注册（checkUpdate / downloadUpdate 都会调用本函数）。
  if (!autoUpdater.listenerCount('error')) {
    autoUpdater.on('error', (err: Error) => {
      console.error(`[updater] electron-updater 错误: ${err?.message ?? err}`);
    });
  }
}

/**
 * 检查更新。
 * 主路径：拉取 version.json 比对（仓库文件，改版本号 + push 即生效，已装软件立即可检查到）；
 * 兜底：version.json 拉取失败时，打包环境回退 electron-updater（latest.yml）检查。
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  const fetched = await fetchVersionManifest();
  if (fetched.ok) {
    const { version, notes, url } = fetched.manifest;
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
      url: typeof url === 'string' && url ? url : DEFAULT_RELEASE_PAGE
    };
  }
  // 兜底：打包环境 electron-updater（latest.yml）；dev 环境直接返回主路径错误
  if (app.isPackaged) {
    try {
      const { autoUpdater } = loadUpdater();
      initAutoUpdater();
      const result = await autoUpdater.checkForUpdates();
      // 无可用更新时 resolve null（当前已是最新）
      if (!result) {
        return {
          ok: true,
          hasUpdate: false,
          currentVersion,
          latestVersion: currentVersion,
          url: DEFAULT_RELEASE_PAGE
        };
      }
      const info = result.updateInfo;
      const latestVersion = info.version;
      const hasUpdate = loadSemver().gt(latestVersion, currentVersion);
      let notes: string | undefined;
      if (typeof info.releaseNotes === 'string') notes = info.releaseNotes;
      else if (Array.isArray(info.releaseNotes)) {
        notes = info.releaseNotes.map((n) => n.note).join('\n') || undefined;
      }
      return {
        ok: true,
        hasUpdate,
        currentVersion,
        // 同主路径：无更新时以当前版本展示
        latestVersion: hasUpdate ? latestVersion : currentVersion,
        notes,
        url: DEFAULT_RELEASE_PAGE
      };
    } catch {
      // 兜底也失败：透出主路径的错误信息
    }
  }
  return {
    ok: false,
    hasUpdate: false,
    currentVersion,
    latestVersion: '',
    error: fetched.error
  };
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

/** 本次会话已下载的安装包路径（installUpdate 白名单：只认主进程自己下载的产物） */
let downloadedInstaller: string | null = null;
/** 正在下载标记：防重复点击并发下载 */
let downloading = false;

/** 向发起下载的窗口推送进度事件 */
function emitProgress(win: BrowserWindow, payload: UpdateDownloadProgress): void {
  if (!win.isDestroyed()) win.webContents.send(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, payload);
}

/**
 * 下载新版本安装包。策略：差量优先 + 直链整包兜底。
 * 1. 差量（electron-updater，仅打包环境）：解析 latest.yml 后**校验其版本与 version.json 一致**
 *    才使用（blockmap 差分下载，仅拉取变化字节）；latest.yml 未同步/异常时不会下载到旧版本。
 * 2. 直链整包（兜底）：流式下载 version.json 的 url（Gitee Release 附件直链），进度推送。
 * 检查与下载共用 version.json 作为单一事实源；
 * 完成时记录安装包路径（差量走 electron-updater 缓存目录 / 整包走 userData/updates/）。
 * 任何失败都会推送 error 事件，不抛异常。
 */
export async function downloadUpdate(win: BrowserWindow): Promise<UpdateDownloadResult> {
  if (downloading) {
    return { ok: false, error: '已有下载任务进行中，请稍候' };
  }
  downloading = true;
  try {
    const fetched = await fetchVersionManifest();
    if (!fetched.ok) throw new Error(fetched.error);
    const { version, url, sha512 } = fetched.manifest;
    if (typeof url !== 'string' || !url) throw new Error('版本清单缺少下载地址');
    const latestVersion = (version as string).trim();
    // 下载前校验：清单版本必须高于当前版本（防对「已是最新」状态误点下载/清单回退时下载旧包）
    const currentVersion = app.getVersion();
    if (!loadSemver().gt(latestVersion, currentVersion)) {
      throw new Error(`当前已是最新版本（v${currentVersion}），无需下载`);
    }

    // ── 差量优先（electron-updater）──
    // 版本一致性校验：electron-updater 下载的是 latest.yml 指向的版本，
    // 若 latest.yml 未随 version.json 同步，会下载到旧版/错误版本 → 直接跳过走直链
    if (app.isPackaged) {
      const { autoUpdater } = loadUpdater();
      let onProgress: ((info: ProgressInfo) => void) | null = null;
      try {
        initAutoUpdater();
        const result = await autoUpdater.checkForUpdates();
        const updaterVersion = result?.updateInfo?.version;
        if (updaterVersion && loadSemver().eq(updaterVersion, latestVersion)) {
          onProgress = (info: ProgressInfo) => {
            emitProgress(win, {
              status: 'downloading',
              received: info.transferred,
              total: info.total,
              percent: Math.min(100, Math.floor(info.percent))
            });
          };
          autoUpdater.on('download-progress', onProgress);
          const files = await autoUpdater.downloadUpdate();
          if (!files || files.length === 0) throw new Error('未获取到下载产物');
          // electron-updater 已自行完成 sha512 校验（与 latest.yml 比对）
          downloadedInstaller = files[0];
          const fileStat = await stat(downloadedInstaller);
          emitProgress(win, {
            status: 'done',
            received: fileStat.size,
            total: fileStat.size,
            percent: 100,
            path: downloadedInstaller
          });
          return { ok: true };
        }
        // latest.yml 版本与 version.json 不一致（未同步）：落直链整包
      } catch {
        // electron-updater 异常（latest.yml 缺失 / 网络失败 / 差量不可用）：落直链整包
      } finally {
        if (onProgress) autoUpdater.removeListener('download-progress', onProgress);
      }
    }

    // ── 直链整包（兜底）──
    const safeUrl = assertSafeRequestUrl(url, 'http');
    // 下载到 userData/updates/（安装包统一管理，覆盖式下载先清残留）
    const targetPath = join(app.getPath('userData'), 'updates', `YoLen-${latestVersion}-setup.exe`);
    await mkdir(join(app.getPath('userData'), 'updates'), { recursive: true });
    await rm(targetPath, { force: true });

    // 双超时：总超时兜底 + 空闲超时（每收到数据重置，慢速下载不误杀）
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    const totalTimer = setTimeout(abort, DOWNLOAD_TIMEOUT_MS);
    let idleTimer: NodeJS.Timeout | null = null;
    const armIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(abort, IDLE_DOWNLOAD_TIMEOUT_MS);
    };
    armIdle();
    try {
      const response = await net.fetch(safeUrl, { signal: controller.signal });
      if (!response.ok || !response.body) {
        throw new Error(`下载失败：HTTP ${response.status}`);
      }
      const total = Number(response.headers.get('content-length') ?? 0);
      const reader = response.body.getReader();
      const file = await open(targetPath, 'w');
      let received = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await file.write(value);
          received += value.length;
          armIdle(); // 收到数据：重置空闲超时
          emitProgress(win, {
            status: 'downloading',
            received,
            total,
            percent: total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0
          });
        }
        await file.close();
      } catch (error) {
        await file.close().catch(() => {});
        // 中断/异常：清理半成品文件，避免下次下载被残留文件干扰
        await rm(targetPath, { force: true }).catch(() => {});
        throw error;
      }

      // 大小校验：Content-Length 已知时实际字节数必须一致（防静默截断）
      if (total > 0 && received !== total) {
        await rm(targetPath, { force: true }).catch(() => {});
        throw new Error(`下载不完整（已接收 ${received} / ${total} 字节），已删除，请重试`);
      }
    } finally {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
    }

    // 完整性校验：sha512 必须由清单提供（缺失直接拒绝，杜绝「清单自证缺口」——
    // version.json 若被仓库/账号篡改，url 与 sha512 同源，但强制必填至少挡住
    // 漏配/半残清单；真正的独立信任锚是下方安装前的 Authenticode 签名校验）
    if (typeof sha512 !== 'string' || !sha512) {
      await rm(targetPath, { force: true }).catch(() => {});
      throw new Error('版本清单缺少 sha512 完整性信息，已拒绝下载（来源不可信）');
    }
    {
      const digest = createHash('sha512')
        .update(await readFile(targetPath))
        .digest('base64');
      if (digest !== sha512) {
        await rm(targetPath, { force: true }).catch(() => {});
        throw new Error('安装包完整性校验失败（sha512 不匹配），已删除，请重试');
      }
    }

    downloadedInstaller = targetPath;
    const fileStat = await stat(targetPath);
    emitProgress(win, {
      status: 'done',
      received: fileStat.size,
      total: fileStat.size,
      percent: 100,
      path: targetPath
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitProgress(win, { status: 'error', received: 0, total: 0, percent: 0, error: message });
    return { ok: false, error: message };
  } finally {
    downloading = false;
  }
}

/**
 * Authenticode 数字签名校验（Windows，安装前调用）：
 * - 签名有效（Valid）：放行（持有有效证书的发布渠道）
 * - 未签名（NotSigned）：当前 B 档发布（无证书）的常态，放行但告警（信任锚退化为 sha512 完整性）
 * - 其余状态（HashMismatch / Invalid / UnknownError）：签名存在但不合法 → 拒绝安装
 * PowerShell 不可用 / 非 Windows：静默跳过（仅依赖 sha512，保持 B 档可用）。
 * 远期上代码签名证书后，此处可升级为「仅放行自有证书签发」并切 autoUpdater.quitAndInstall()。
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
 * 安装更新（B 档，无证书）：打开本次会话下载的安装包，并稍后退出应用。
 * - 先启动安装器，再退出本进程：避免 YoLen.exe 被占用导致 NSIS 覆盖文件失败；
 * - NSIS 安装器默认 runAfterFinish=true，安装完成会自动运行新版；
 * - 有代码签名证书后，此处替换为 autoUpdater.quitAndInstall() 即升级为全自动静默安装（A 档）。
 * 仅接受主进程 downloadUpdate 记录的路径，渲染层无法指定任意路径（防滥用）。
 */
export async function installUpdate(): Promise<UpdateDownloadResult> {
  if (!downloadedInstaller) {
    return { ok: false, error: '尚未下载安装包' };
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
