import { app, BrowserWindow, clipboard, ipcMain } from 'electron';
import { readFile } from 'fs/promises';
import { join } from 'path';
import {
  IpcChannels,
  type AppChangelogResult,
  type AppInfo,
  type TitleBarThemeColors
} from '@shared/types';
import {
  exportApiRequest,
  importApiRequest,
  pickApiTextFile,
  sendApiRequest
} from './handlers/api';
import { registerApiCookieHandlers } from './handlers/api/apiCookies';
import { registerApiScriptHandlers } from './handlers/api/apiScript';
import { registerWebSocketHandlers } from './handlers/api/websocket';
import { registerSseHandlers } from './handlers/api/sse';
import { registerDatabaseHandlers } from './handlers/db';
import { registerSshHandlers } from './handlers/ssh';
import { registerStoreHandlers } from './handlers/store';
import { registerMqHandlers } from './handlers/mq';
import { registerDriverHandlers } from './handlers/drivers';
import { getBackground, removeBackground, saveBackground } from './handlers/bg';
import { exportConfigBundle, pickConfigFileText } from './handlers/config';
import { checkUpdate, downloadUpdate, openUpdatePage } from './handlers/updater';
import { installIpcTrustGuard } from './security/trust';
import { installQuitCleanup } from './lifecycle';
import { initProxy, testProxyConnectivity } from '../proxy';
import { messageOf } from '@shared/utils';

/** 收集应用信息（版本 / 平台 / 运行时版本） */
function collectAppInfo(): AppInfo {
  return {
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node
    }
  };
}

/** 读取更新日志 CHANGELOG.md（开发时为项目根，打包后为应用目录内） */
async function readChangelog(): Promise<AppChangelogResult> {
  try {
    const candidates = [app.getAppPath(), process.cwd()];
    for (const base of candidates) {
      const file = join(base, 'CHANGELOG.md');
      try {
        const content = await readFile(file, 'utf-8');
        return { ok: true, content };
      } catch {
        // 尝试下一个候选路径
      }
    }
    return { ok: false, content: '', error: '未找到 CHANGELOG.md' };
  } catch (error) {
    return {
      ok: false,
      content: '',
      error: messageOf(error)
    };
  }
}

/**
 * IPC 处理器注册中心。
 * 各业务模块（终端 / 数据库 / API）的 IPC handler 统一在这里注册，
 * 通道名与类型定义见 src/shared/types/ipc.ts。
 */
export function registerIpcHandlers(): void {
  // 所有 IPC 通道统一要求可信来源（应用自身渲染层），防 XSS/恶意导航滥用
  installIpcTrustGuard();
  ipcMain.handle(IpcChannels.APP_GET_INFO, () => collectAppInfo());
  // 写入系统剪贴板：渲染层 navigator.clipboard 受 window.ts 的全拒权限处理器限制（非用户手势/失焦时失败），
  // 统一由主进程 clipboard 落盘，复制菜单/按钮不再静默失败
  ipcMain.handle(IpcChannels.CLIPBOARD_WRITE, (_event, text: unknown) => {
    if (typeof text !== 'string') return;
    clipboard.writeText(text);
  });
  ipcMain.handle(IpcChannels.APP_GET_CHANGELOG, () => readChangelog());
  // Windows 系统窗口按钮 overlay 配色跟随主题（macOS 为红绿灯按钮，无需处理）
  ipcMain.handle(IpcChannels.WINDOW_SET_TITLEBAR_THEME, (event, colors: TitleBarThemeColors) => {
    if (process.platform !== 'win32') return;
    // 参数校验：颜色须为 #rrggbb / #aarrggbb 格式，防非法值注入 setTitleBarOverlay 抛异常
    const validColor = (c: unknown): c is string =>
      typeof c === 'string' && /^#[0-9a-f]{6,8}$/i.test(c);
    if (!colors || typeof colors !== 'object') return;
    const { color, symbolColor } = colors as Partial<TitleBarThemeColors>;
    if (!validColor(color) || !validColor(symbolColor)) return;
    BrowserWindow.fromWebContents(event.sender)?.setTitleBarOverlay(colors);
  });
  // 入参类型为 unknown：handler 内部逐项校验（checkApiRequest），不信任渲染层送来的形状
  ipcMain.handle(IpcChannels.API_SEND_REQUEST, (_event, request: unknown) =>
    sendApiRequest(request)
  );
  ipcMain.handle(IpcChannels.API_EXPORT_REQUEST, (_event, data: unknown) => exportApiRequest(data));
  ipcMain.handle(IpcChannels.API_IMPORT_REQUEST, () => importApiRequest());
  // 选择文本文件（OpenAPI/Swagger 导入；解析在渲染层）+ Cookie jar + 前置/后置脚本沙箱
  ipcMain.handle(IpcChannels.API_PICK_TEXT_FILE, () => pickApiTextFile());
  registerApiCookieHandlers();
  registerApiScriptHandlers();
  registerWebSocketHandlers();
  registerSseHandlers();
  registerDatabaseHandlers();
  registerSshHandlers();
  registerStoreHandlers();
  // 代理模块依赖 store 的写监听（配置一改立即失效缓存），故必须在其之后初始化
  initProxy();
  // 代理连通性测试（设置页「测试连接」）：走与真实请求相同的出网路径，结果即真实可用性
  ipcMain.handle(IpcChannels.PROXY_TEST, (_event, input: unknown) => testProxyConnectivity(input));
  registerMqHandlers();
  // 驱动管理（设置页）：检查更新 / 更新单个驱动到范围内最高版本
  registerDriverHandlers();
  // 内容区背景图片（保存 dataURL / 移除 / 读取当前 URL）
  ipcMain.handle(IpcChannels.BG_SAVE, (_event, dataUrl: string) => saveBackground(dataUrl));
  ipcMain.handle(IpcChannels.BG_REMOVE, () => removeBackground());
  ipcMain.handle(IpcChannels.BG_GET, () => getBackground());
  // 配置迁移的文件层：导出（保存对话框 + 原子写）/ 导入（打开对话框 + 大小上限后读取）。
  // 入参类型为 unknown：导出包外形由 configValidate.validateExportBundle 逐项校验，
  // 不信任渲染层送来的形状（与 API_SEND_REQUEST 同处理方式）
  ipcMain.handle(IpcChannels.CONFIG_EXPORT_ALL, (event, bundle: unknown) =>
    exportConfigBundle(BrowserWindow.fromWebContents(event.sender), bundle)
  );
  ipcMain.handle(IpcChannels.CONFIG_IMPORT_FILE, (event) =>
    pickConfigFileText(BrowserWindow.fromWebContents(event.sender))
  );
  // 检查更新（版本清单比对：GitHub 主通道，失败回退 Gitee）与打开下载页（仅 http/https）
  ipcMain.handle(IpcChannels.APP_CHECK_UPDATE, () => checkUpdate());
  ipcMain.handle(IpcChannels.APP_OPEN_UPDATE_PAGE, (_event, url: string) => openUpdatePage(url));
  // 内置下载更新安装包（流式下载 + sha512 校验，进度经 UPDATE_DOWNLOAD_PROGRESS 推送）
  ipcMain.handle(IpcChannels.APP_DOWNLOAD_UPDATE, (event) =>
    downloadUpdate(BrowserWindow.fromWebContents(event.sender)!)
  );
  // 退出清理拦截（必须在各模块注册完清理任务之后）：before-quit 里等待连接真正关闭
  installQuitCleanup();
}
