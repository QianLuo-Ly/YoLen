import { app, shell, BrowserWindow } from 'electron';
import { join } from 'path';

/** 解析应用图标路径：dev 读项目根 build/，打包后读 resources 目录（extraResources 注入） */
function resolveIconPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'icon.png');
  }
  return join(app.getAppPath(), 'build', 'icon.png');
}

/**
 * 创建主窗口。窗口相关配置集中于此，便于后续扩展（多窗口、持久化窗口状态等）。
 */
export function createMainWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    // 中性底色（跟随界面深色默认值）：防启动白闪，与暗色界面统一
    backgroundColor: '#1a1a1a',
    title: 'YoLen',
    icon: resolveIconPath(),
    // 自定义标题栏：隐藏系统标题栏，由渲染层自绘（保留系统窗口按钮 overlay）
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    titleBarOverlay:
      process.platform === 'win32'
        ? { color: '#202020', symbolColor: '#8b949e', height: 40 }
        : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
  });

  // 外部链接一律交给系统浏览器，不在应用内新开窗口（仅允许 http/https，防 file: 等协议）
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // 顶层导航防护：只允许加载应用自身页面（dev server / 打包产物），
  // 防止渲染层被诱导导航到任意站点后 preload API 注入到陌生 origin
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL'];
    const allowed = devUrl ? url.startsWith(devUrl) : url.startsWith('file://');
    if (!allowed) {
      event.preventDefault();
    }
  });

  // 开发模式走 electron-vite dev server，生产模式加载打包产物
  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return mainWindow;
}
