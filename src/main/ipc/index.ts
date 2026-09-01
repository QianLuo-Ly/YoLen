import { app, BrowserWindow, ipcMain } from 'electron';
import { readFile } from 'fs/promises';
import { join } from 'path';
import {
  IpcChannels,
  type ApiRequestData,
  type ApiRequestItem,
  type AppChangelogResult,
  type AppInfo,
  type TitleBarThemeColors
} from '@shared/types';
import { exportApiRequest, importApiRequest, sendApiRequest } from './handlers/api';
import { registerWebSocketHandlers } from './handlers/websocket';
import { registerSseHandlers } from './handlers/sse';
import { registerDatabaseHandlers } from './handlers/db';
import { registerSshHandlers } from './handlers/ssh';
import { registerStoreHandlers } from './handlers/store';
import { registerMqHandlers } from './handlers/mq';
import { registerK8sHandlers } from './handlers/k8s';
import { getBackground, removeBackground, saveBackground } from './handlers/bg';
import { checkUpdate, downloadUpdate, installUpdate, openUpdatePage } from './handlers/updater';
import { installIpcTrustGuard } from './trust';

/** 收集应用信息（版本 / 平台 / 运行时版本） */
function collectAppInfo(): AppInfo {
  return {
    version: app.getVersion(),
    platform: process.platform,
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
      error: error instanceof Error ? error.message : String(error)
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
  ipcMain.handle(IpcChannels.API_SEND_REQUEST, (_event, request: ApiRequestData) =>
    sendApiRequest(request)
  );
  ipcMain.handle(IpcChannels.API_EXPORT_REQUEST, (_event, data: ApiRequestItem) =>
    exportApiRequest(data)
  );
  ipcMain.handle(IpcChannels.API_IMPORT_REQUEST, () => importApiRequest());
  registerWebSocketHandlers();
  registerSseHandlers();
  registerDatabaseHandlers();
  registerSshHandlers();
  registerStoreHandlers();
  registerMqHandlers();
  registerK8sHandlers();
  // 内容区背景图片（保存 dataURL / 移除 / 读取当前 URL）
  ipcMain.handle(IpcChannels.BG_SAVE, (_event, dataUrl: string) => saveBackground(dataUrl));
  ipcMain.handle(IpcChannels.BG_REMOVE, () => removeBackground());
  ipcMain.handle(IpcChannels.BG_GET, () => getBackground());
  // 检查更新（Gitee version.json 比对）与打开下载页（仅 http/https）
  ipcMain.handle(IpcChannels.APP_CHECK_UPDATE, () => checkUpdate());
  ipcMain.handle(IpcChannels.APP_OPEN_UPDATE_PAGE, (_event, url: string) => openUpdatePage(url));
  // 内置下载更新安装包（electron-updater 差量下载，进度经 UPDATE_DOWNLOAD_PROGRESS 推送）
  ipcMain.handle(IpcChannels.APP_DOWNLOAD_UPDATE, (event) =>
    downloadUpdate(BrowserWindow.fromWebContents(event.sender)!)
  );
  // 安装更新：增量自更新（应用变更后自动重启）/ 完整安装包（打开安装器并退出应用）
  ipcMain.handle(IpcChannels.APP_INSTALL_UPDATE, (event) =>
    installUpdate(BrowserWindow.fromWebContents(event.sender)!)
  );
}
