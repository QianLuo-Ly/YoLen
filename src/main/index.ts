import { app, BrowserWindow, net, protocol } from 'electron';
import { createMainWindow, readStoredThemePreference, resolveWindowTheme } from './window';
import { registerIpcHandlers } from './ipc';
import { findBackgroundFile } from './ipc/handlers/bg';
import { cleanupUpdateDir } from './ipc/handlers/updater';
import { perfLog } from './perf';
import { pathToFileURL } from 'url';
import { appendFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { startUpdateOverlay } from './updateOverlay';
import { isUpdateOverlayLaunch } from './updateOverlayArgs';

if (isUpdateOverlayLaunch(process.argv)) {
  // 「更新中」覆盖窗口（见 updateOverlay.ts）：同可执行文件的独立实例，
  // 不走单实例锁 / IPC / 主窗口初始化，避免与正在退出的主应用和安装器互相干扰。
  startUpdateOverlay(process.argv);
} else {
  perfLog('main-module-eval');

  // 自定义协议：渲染层加载内容区背景图（yolen-bg://，绕过 CSP img-src 对 file:// 的拦截）。
  // registerSchemesAsPrivileged 必须在 app ready 之前调用。
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'yolen-bg',
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    }
  ]);

  /**
   * 全局异常兜底：记录 + 限频 + 崩溃日志落盘。
   * - 数据库驱动（pg/mysql/redis 等）在连接中断等场景可能触发未监听错误事件，
   *   若无兜底会抛 uncaughtException 导致主进程崩溃闪退——记录日志并继续运行，
   *   失效连接由后续查询错误路径清理。
   * - 60 秒内崩溃超过阈值主动退出：持续异常说明主进程处于半死状态（连接池/驱动
   *   状态不一致），带病运行掩盖根因，不如退出让用户重启。
   * - 结构化日志写 userData/logs/crash.log，便于反馈排查。
   */
  const crashTimestamps: number[] = [];
  const CRASH_WINDOW_MS = 60_000;
  const CRASH_THRESHOLD = 3;

  function recordCrash(tag: string, detail: unknown): void {
    const message = detail instanceof Error ? (detail.stack ?? detail.message) : String(detail);
    console.error(`[main] ${tag}:`, detail instanceof Error ? detail.message : detail);
    const now = Date.now();
    crashTimestamps.push(now);
    while (crashTimestamps.length > 0 && now - crashTimestamps[0] > CRASH_WINDOW_MS) {
      crashTimestamps.shift();
    }
    if (crashTimestamps.length >= CRASH_THRESHOLD) {
      console.error(
        `[main] ${CRASH_WINDOW_MS / 1000}s 内崩溃 ${crashTimestamps.length} 次，主动退出防带病运行`
      );
      app.exit(1);
      return;
    }
    try {
      const dir = join(app.getPath('userData'), 'logs');
      void mkdir(dir, { recursive: true })
        .then(() =>
          appendFile(
            join(dir, 'crash.log'),
            `[${new Date().toISOString()}] ${tag}: ${message}\n`,
            'utf-8'
          )
        )
        .catch(() => undefined);
    } catch {
      // 日志写入失败不阻断
    }
  }

  process.on('uncaughtException', (err) => recordCrash('uncaughtException', err));
  process.on('unhandledRejection', (reason) => recordCrash('unhandledRejection', reason));

  // 单实例锁：防双实例并发写共享存储（userData/store / userData/drivers / updates 目录）
  // 互相覆盖损坏配置，或更新场景同时启动两个安装器
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    // 第二个实例启动时聚焦已有窗口（配置/数据都在主实例，无需重建）
    app.on('second-instance', () => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
    });

    app.whenReady().then(async () => {
      perfLog('app-ready');
      registerIpcHandlers();
      perfLog('ipc-registered');
      // 更新收尾：删掉上轮升级留下的安装包。成功路径上那个包当时正被安装器进程占用，
      // 本进程删不掉 —— 新版第一次启动是唯一可靠的时机（也顺带清掉历史版本堆积）。
      void cleanupUpdateDir();
      // 背景图协议：读取 userData/background.<ext>，缺失时返回 404
      protocol.handle('yolen-bg', async () => {
        const file = await findBackgroundFile();
        if (!file) return new Response('not found', { status: 404 });
        return net.fetch(pathToFileURL(file).toString());
      });
      // 主题偏好必须在建窗口前读出来：窗口底色/标题栏 overlay 只能用初值，
      // 等渲染层起来再同步会让浅色用户先看到一次深色跳变
      const themePref = await readStoredThemePreference();
      perfLog('theme-pref-read');
      createMainWindow(resolveWindowTheme(themePref));
      perfLog('window-created');

      // macOS 上点击 Dock 图标时若无窗口则重建
      app.on('activate', async () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          createMainWindow(resolveWindowTheme(await readStoredThemePreference()));
        }
      });
    });

    // macOS 惯例：关闭所有窗口后应用常驻
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });
  }
}
