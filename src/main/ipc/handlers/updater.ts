import { app, net, shell, type BrowserWindow } from 'electron';
import { stat } from 'node:fs/promises';
import semver from 'semver';
import { autoUpdater, type ProgressInfo } from 'electron-updater';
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
 * version.json 格式：{ "version": "1.4.1", "notes": "更新说明", "url": "下载直链" }
 * 每次发版：改 package.json 版本 → build:win → 更新 CHANGELOG.md →
 * 上传安装包到 Gitee Release（tag 与版本一致）→ 更新本清单。
 * 注意：仓库须保持公开（private 仓库 raw 下载需认证）。
 */
const UPDATE_MANIFEST_URL = 'https://gitee.com/YoLen_Ly/yolen/raw/master/version.json';
/** 默认发布页：从清单地址推导 Gitee releases 页（version.json 未提供 url 时兜底） */
const DEFAULT_RELEASE_PAGE = UPDATE_MANIFEST_URL.replace(
  /\/raw\/[^/]+\/version\.json$/,
  '/releases'
);
/** 检查超时：10 秒（启动静默检查不阻塞、失败自动降级） */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * 增量更新（electron-updater）：
 * - 打包环境读 app-update.yml（electron-builder 由 publish 配置生成），
 *   差量下载只拉取变化字节（安装包 90MB 时通常仅数 MB）；
 * - B 档（无代码签名证书）：下载完成后打开安装包由用户确认安装；
 * - A 档（有证书后）：把 installUpdate 换成 autoUpdater.quitAndInstall() 即全自动。
 */
function initAutoUpdater(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
}

/**
 * 检查更新。
 * 打包环境优先走 electron-updater（读 latest.yml，可差量下载）；
 * dev 环境或 updater 异常时回退轻量 version.json 检查（保持开发可测、启动静默不打扰）。
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  if (app.isPackaged) {
    try {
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
      let notes: string | undefined;
      if (typeof info.releaseNotes === 'string') notes = info.releaseNotes;
      else if (Array.isArray(info.releaseNotes)) {
        notes = info.releaseNotes.map((n) => n.note).join('\n') || undefined;
      }
      return {
        ok: true,
        hasUpdate: semver.gt(latestVersion, currentVersion),
        currentVersion,
        latestVersion,
        notes,
        url: DEFAULT_RELEASE_PAGE
      };
    } catch {
      // updater 未就绪/异常（如 latest.yml 缺失）→ 回退 version.json
    }
  }
  return checkUpdateLegacy();
}

/** 轻量检查：拉取 Gitee 上 version.json 比对（dev / updater 回退路径） */
async function checkUpdateLegacy(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  try {
    const response = await net.fetch(UPDATE_MANIFEST_URL, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    if (!response.ok) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: '',
        error: `版本服务器响应异常（HTTP ${response.status}）`
      };
    }
    const manifest = (await response.json()) as {
      version?: unknown;
      notes?: unknown;
      url?: unknown;
    };
    const latestVersion = typeof manifest.version === 'string' ? manifest.version.trim() : '';
    if (!latestVersion || !semver.valid(latestVersion)) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion,
        error: '版本清单格式不正确（缺少合法的 version 字段）'
      };
    }
    return {
      ok: true,
      hasUpdate: semver.gt(latestVersion, currentVersion),
      currentVersion,
      latestVersion,
      notes: typeof manifest.notes === 'string' ? manifest.notes : undefined,
      url: typeof manifest.url === 'string' && manifest.url ? manifest.url : DEFAULT_RELEASE_PAGE
    };
  } catch (error) {
    return {
      ok: false,
      hasUpdate: false,
      currentVersion,
      latestVersion: '',
      error: error instanceof Error ? error.message : String(error)
    };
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

/** 本次会话已下载的安装包路径（installUpdate 白名单：只认主进程自己下载的产物） */
let downloadedInstaller: string | null = null;
/** 正在下载标记：防重复点击并发下载 */
let downloading = false;

/** 向发起下载的窗口推送进度事件 */
function emitProgress(win: BrowserWindow, payload: UpdateDownloadProgress): void {
  if (!win.isDestroyed()) win.webContents.send(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, payload);
}

/**
 * 内置下载新版本安装包（electron-updater 差量下载，仅拉取变化字节）。
 * 进度经 UPDATE_DOWNLOAD_PROGRESS 事件推送给发起窗口；
 * 完成时记录安装包路径（electron-updater 下载到其缓存目录）。
 * 任何失败都会推送 error 事件，不抛异常。
 */
export async function downloadUpdate(win: BrowserWindow): Promise<UpdateDownloadResult> {
  if (downloading) {
    return { ok: false, error: '已有下载任务进行中，请稍候' };
  }
  initAutoUpdater();
  downloading = true;
  const onProgress = (info: ProgressInfo): void => {
    emitProgress(win, {
      status: 'downloading',
      received: info.transferred,
      total: info.total,
      percent: Math.min(100, Math.floor(info.percent))
    });
  };
  autoUpdater.on('download-progress', onProgress);
  try {
    const files = await autoUpdater.downloadUpdate();
    if (!files || files.length === 0) throw new Error('未获取到下载产物');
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
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitProgress(win, { status: 'error', received: 0, total: 0, percent: 0, error: message });
    return { ok: false, error: message };
  } finally {
    autoUpdater.removeListener('download-progress', onProgress);
    downloading = false;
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
    const error = await shell.openPath(downloadedInstaller);
    if (error) return { ok: false, error };
    // 安装器进程已启动：短暂缓冲后退出应用（覆盖安装需要旧进程先退出）
    setTimeout(() => app.quit(), 800);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
