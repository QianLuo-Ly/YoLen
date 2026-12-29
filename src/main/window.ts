import { app, shell, BrowserWindow, Menu, nativeTheme } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { join } from 'path';
import type { ResolvedTheme } from '@shared/types';
import { TITLEBAR_OVERLAY_COLORS, WINDOW_BACKGROUND_COLORS } from '@shared/types';
import { isTrustedUrl } from './ipc/security/trust';
import { readStoreValue } from './ipc/handlers/store';
import { PERF_ENABLED, perfLog } from './perf';

/**
 * 读取主题偏好（'light' | 'dark' | 'system'，未设置返回 null）。
 * 主进程建窗口时渲染层尚未起来、读不到 localStorage，但主题本来就经 persist
 * 双写在 userData/store/theme.json，主进程直接读文件即可（不需要额外协议）。
 * 读失败一律当未设置（跟随系统），绝不因此阻断建窗口。
 */
export async function readStoredThemePreference(): Promise<string | null> {
  try {
    const value = await readStoreValue('theme');
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** 主题偏好 → 生效主题：未设置 / 'system' 跟随系统（nativeTheme 此时已可用） */
export function resolveWindowTheme(pref: string | null): ResolvedTheme {
  if (pref === 'light' || pref === 'dark') return pref;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/** 解析应用图标路径：dev 读项目根 build/，打包后读 resources 目录（extraResources 注入） */
function resolveIconPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'icon.png');
  }
  return join(app.getAppPath(), 'build', 'icon.png');
}

/**
 * 创建主窗口。窗口相关配置集中于此，便于后续扩展（多窗口、持久化窗口状态等）。
 * `theme` 是建窗口瞬间的生效主题：窗口底色与标题栏 overlay 都按它取初值，
 * 避免浅色主题用户在渲染层就绪前看到一次深色跳变（渲染层起来后仍会同步覆盖）。
 */
export function createMainWindow(theme: ResolvedTheme): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    // 底色跟随生效主题（与 --bg-app 对齐）：防启动白闪/黑闪
    backgroundColor: WINDOW_BACKGROUND_COLORS[theme],
    title: 'YoLen',
    icon: resolveIconPath(),
    // 自定义标题栏：隐藏系统标题栏，由渲染层自绘（保留系统窗口按钮 overlay）
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    titleBarOverlay:
      process.platform === 'win32' ? { ...TITLEBAR_OVERLAY_COLORS[theme], height: 40 } : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // 启动默认最大化：占满屏幕但保留任务栏与窗口按钮（窗口尚为隐藏态时最大化，ready-to-show 展示即满屏，无闪动）
  mainWindow.maximize();

  mainWindow.on('ready-to-show', () => {
    perfLog('window-ready-to-show');
    mainWindow.show();
    // 性能诊断模式：展示后 4 秒自动退出，便于脚本化采集启动耗时
    if (PERF_ENABLED) {
      setTimeout(() => {
        perfLog('perf-run-quit');
        app.quit();
      }, 4000);
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    perfLog('renderer-did-finish-load');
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
  // （严格同源比较，避免 `localhost:5199.evil.com` 这类前缀伪造绕过）
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedUrl(url)) {
      event.preventDefault();
    }
  });

  // 子框架导航（iframe 等）与顶层同策略拦截：防未来引入远程内容 iframe 预览时
  // 子框架导航到任意 origin 新增不可信 DOM 面（目前无 iframe，属纵深防御）
  mainWindow.webContents.on('will-frame-navigate', (details) => {
    if (!isTrustedUrl(details.url)) {
      details.preventDefault();
    }
  });

  // 权限请求一律拒绝（通知/地理位置/摄像头/麦克风等）：本应用无权限需求，
  // 防止被攻陷的渲染层借权限请求扩大能力面
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false)
  );
  // 权限**检查**同样一律拒绝：navigator.permissions.query 等不触发 request 事件的
  // 探测路径走这里，Electron 官方建议两个 handler 成对设置（缺一个就是半开的面）
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);

  // 右键编辑菜单：Electron 默认不显示原生右键菜单，导致输入框无法右键粘贴/复制。
  // 这里为可编辑控件（input/textarea/contenteditable）与选中文本补标准编辑菜单
  // （撤销/重做/剪切/复制/粘贴/全选，按 editFlags 精确控制可用态）。
  // 渲染层业务右键菜单（侧边栏/表格/终端/tab 等）均已调用 preventDefault，
  // 不会触发本事件（Chromium 行为），因此不会出现双菜单冲突。
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const editable = params.isEditable;
    const hasSelection = (params.selectionText ?? '').trim().length > 0;
    if (!editable && !hasSelection) return;
    const { editFlags } = params;
    const template: MenuItemConstructorOptions[] = [];
    // 显式给中文 label：Electron 的 role 默认标签跟随应用 locale（默认 en-US），
    // 中文系统上仍会显示英文；指定 label 不影响 role 自带的快捷键与原生编辑行为
    if (editable) {
      template.push(
        { role: 'undo', label: '撤销', enabled: editFlags.canUndo },
        { role: 'redo', label: '重做', enabled: editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', label: '剪切', enabled: editFlags.canCut },
        { role: 'copy', label: '复制', enabled: editFlags.canCopy },
        { role: 'paste', label: '粘贴', enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', label: '全选', enabled: editFlags.canSelectAll }
      );
    } else if (editFlags.canCopy) {
      // 非可编辑区域选中了文本：仅提供复制（canCopy 为 false 时不弹禁用项）
      template.push({ role: 'copy', label: '复制' });
    }
    Menu.buildFromTemplate(template).popup({ window: mainWindow });
  });

  // CSP 由 src/renderer/index.html 的 meta 标签统一声明（单一起源，避免与 header 双重叠加取交集）。
  // 注意：dev 模式 vite/react-refresh 会注入内联模块脚本，header 注入 script-src 'self'（无 unsafe-inline）
  // 会拦截它导致黑屏，故不在主进程重复注入 CSP。

  // 开发模式走 electron-vite dev server，生产模式加载打包产物
  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(
      join(__dirname, '../renderer/index.html'),
      // 性能诊断模式：向渲染层注入 ?perf=1，驱动 main.tsx 输出阶段耗时
      PERF_ENABLED ? { query: { perf: '1' } } : undefined
    );
  }

  return mainWindow;
}
