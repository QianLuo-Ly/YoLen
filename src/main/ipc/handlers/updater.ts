import { app, net, shell, type BrowserWindow } from 'electron';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { Readable, PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import semver from 'semver';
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
/** 安装包下载总超时：15 分钟（慢网兜底，防连接悬挂） */
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * 检查更新：拉取 version.json → semver 比对。
 * 任何失败（网络不可达 / 超时 / 格式错误）都返回 ok=false 而非抛异常，
 * 渲染层据此静默降级（启动自动检查不打扰用户，关于页显示失败可重试）。
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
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

/** 本次会话已下载的安装包路径（openDownloadedInstaller 白名单：只认主进程自己下载的产物） */
let downloadedInstaller: string | null = null;
/** 正在下载标记：防重复点击并发下载 */
let downloading = false;

/** 向发起下载的窗口推送进度事件 */
function emitProgress(win: BrowserWindow, payload: UpdateDownloadProgress): void {
  if (!win.isDestroyed()) win.webContents.send(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, payload);
}

/**
 * 内置下载新版本安装包：流式下载到系统下载目录，进度经 UPDATE_DOWNLOAD_PROGRESS
 * 事件推送给发起窗口。文件名为 URL 末尾文件名（YoLen-x.y.z-setup.exe）。
 * 任何失败都会清理半成品文件并推送 error 事件，不抛异常。
 */
export async function downloadUpdate(
  url: string,
  win: BrowserWindow
): Promise<UpdateDownloadResult> {
  if (downloading) {
    return { ok: false, error: '已有下载任务进行中，请稍候' };
  }
  // SSRF 纵深防御：仅允许 http/https 目标
  let safeUrl: string;
  let targetPath: string;
  try {
    safeUrl = assertSafeRequestUrl(url, 'http');
    const fileName =
      decodeURIComponent(new URL(safeUrl).pathname.split('/').pop() ?? '') || 'YoLen-setup.exe';
    targetPath = join(app.getPath('downloads'), fileName);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  downloading = true;
  let received = 0;
  let total = 0;
  try {
    emitProgress(win, { status: 'downloading', received, total, percent: 0 });
    const response = await net.fetch(safeUrl, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`下载失败（HTTP ${response.status}）`);
    }
    total = Number(response.headers.get('content-length')) || 0;
    const outStream = createWriteStream(targetPath);
    // 进度插桩：统计已写字节并推送（web ReadableStream → Node 流，pipeline 处理背压与错误）
    const counter = new PassThrough();
    counter.on('data', (chunk: Buffer) => {
      received += chunk.length;
      emitProgress(win, {
        status: 'downloading',
        received,
        total,
        percent: total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0
      });
    });
    const nodeStream = Readable.fromWeb(
      response.body as unknown as import('node:stream/web').ReadableStream
    );
    await pipeline(nodeStream, counter, outStream);

    downloadedInstaller = targetPath;
    emitProgress(win, { status: 'done', received, total, percent: 100, path: targetPath });
    return { ok: true };
  } catch (error) {
    // 清理半成品，避免残留占用磁盘
    try {
      await unlink(targetPath);
    } catch {
      // 文件可能未创建，忽略
    }
    const message = error instanceof Error ? error.message : String(error);
    emitProgress(win, { status: 'error', received, total, percent: 0, error: message });
    return { ok: false, error: message };
  } finally {
    downloading = false;
  }
}

/**
 * 安装更新：打开本次会话已下载的安装包，并稍后退出应用。
 * - 先启动安装器，再退出本进程：避免 YoLen.exe 被占用导致 NSIS 覆盖文件失败；
 * - NSIS 安装器默认 runAfterFinish=true，安装完成会自动运行新版，
 *   由此实现「下载 → 安装 → 自动重启」的完整闭环。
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
