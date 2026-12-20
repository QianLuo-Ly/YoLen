import { app, BrowserWindow } from 'electron';
import { join } from 'path';
import { OVERLAY_CARD_BACKGROUND_COLORS, type ResolvedTheme } from '@shared/types';
import { readStoreValue } from './ipc/handlers/store';
import { readStoredThemePreference, resolveWindowTheme } from './window';
import { parseUpdateOverlayArgs } from './updateOverlayArgs';

/**
 * 职责：「更新中」覆盖窗口（独立 Electron 进程）。
 *
 * 背景：自动更新是静默安装——旧进程必须先退出，安装器才能覆盖 YoLen.exe；
 *       旧进程一退，应用内弹窗/Toast 全部消失，解压约 97MB 的几十秒里用户完全
 *       不知道是否在更新（甚至以为软件闪退了）。主进程在退出前以
 *       `--yolen-update-overlay --yolen-update-pid=<安装器 pid>` 拉起本进程，
 *       由它在屏幕中央显示不可关闭的转圈提示，安装器退出（新版拉起）后自行关闭。
 *
 * 约束：
 * - 不取单实例锁（主应用正持锁且即将退出；安装器装完拉起的新版要能正常拿到锁）；
 * - 窗口不可手动关闭：拦截 close（含 Alt+F4），只由轮询到安装器退出或兜底时限收尾；
 * - 主题/强调色沿用主进程同一份存储（packaged 下 localStorage 未必已同步到新 origin，
 *   直接读 userData/store 文件最稳）。
 * - 兜底时限：拿不到安装器 pid（提权脚本异常等）或安装器迟迟不退出时，窗口必须能自己消失，
 *   不能留一个永远转圈、点不掉的窗口挡在屏幕上。
 */

/** 轮询安装器进程是否退出的间隔 */
const POLL_MS = 400;
/** 安装器退出后稍等再收窗口：给 --force-run 拉起的新版窗口留出显示时间 */
const AFTER_EXIT_MS = 1500;
/** 有 pid 时的最长展示时限（安装器卡住时也不能永远转圈） */
const MAX_WAIT_MS = 5 * 60 * 1000;
/** 无 pid 时的兜底展示时限 */
const NO_PID_MAX_MS = 60 * 1000;

/**
 * 进程是否仍存活。
 * Windows 下非提权进程探测提权进程会拿到 EPERM（无权打开 ≠ 不存在）——
 * 只有 ESRCH 才代表进程已退出；其余错误保守视为存活，避免窗口提前收掉。
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** 读取用户强调色（非法/缺失返回 null，由页面回退默认冰蓝） */
async function readStoredAccent(): Promise<string | null> {
  try {
    const value = await readStoreValue('accent');
    return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function resolveOverlayIcon(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'icon.png')
    : join(app.getAppPath(), 'build', 'icon.png');
}

function loadOverlayPage(
  win: BrowserWindow,
  theme: ResolvedTheme,
  accent: string | null,
  version: string
): void {
  const query: Record<string, string> = { theme, version };
  if (accent) query.accent = accent;
  if (process.env['ELECTRON_RENDERER_URL']) {
    const url = new URL('overlay.html', `${process.env['ELECTRON_RENDERER_URL']}/`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(join(__dirname, '../renderer/overlay.html'), { query });
  }
}

/** 进入覆盖窗口模式（由 main/index.ts 在其它启动逻辑之前调用） */
export function startUpdateOverlay(argv: readonly string[]): void {
  const args = parseUpdateOverlayArgs(argv);
  void app.whenReady().then(async () => {
    const theme = resolveWindowTheme(await readStoredThemePreference());
    const accent = await readStoredAccent();

    let allowClose = false;
    const win = new BrowserWindow({
      width: 420,
      height: 208,
      center: true,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: OVERLAY_CARD_BACKGROUND_COLORS[theme],
      title: 'YoLen 更新',
      icon: resolveOverlayIcon(),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    win.setMenu(null);
    // 不可关闭：屏蔽标题栏 / Alt+F4 / taskkill 之外的关闭入口，只允许本进程收尾退出
    win.on('close', (event) => {
      if (!allowClose) event.preventDefault();
    });
    win.once('ready-to-show', () => win.show());
    loadOverlayPage(win, theme, accent, args.version);

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      allowClose = true;
      app.quit();
    };

    const startedAt = Date.now();
    const timer = setInterval(() => {
      const pid = args.pid;
      if (pid === null) {
        // 没有安装器 pid：只按兜底时限展示（正常链路不会走到这里）
        if (Date.now() - startedAt >= NO_PID_MAX_MS) {
          clearInterval(timer);
          finish();
        }
        return;
      }
      if (!isProcessAlive(pid)) {
        clearInterval(timer);
        setTimeout(finish, AFTER_EXIT_MS);
        return;
      }
      if (Date.now() - startedAt >= MAX_WAIT_MS) {
        clearInterval(timer);
        finish();
      }
    }, POLL_MS);
  });
}
