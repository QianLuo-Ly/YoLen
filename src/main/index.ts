import { app, BrowserWindow, net, protocol } from 'electron';
import { createMainWindow } from './window';
import { registerIpcHandlers } from './ipc';
import { findBackgroundFile } from './ipc/handlers/bg';
import { pathToFileURL } from 'url';

// 自定义协议：渲染层加载内容区背景图（yolen-bg://，绕过 CSP img-src 对 file:// 的拦截）。
// registerSchemesAsPrivileged 必须在 app ready 之前调用。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'yolen-bg',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
]);

// 兜底：数据库驱动（pg/mysql/redis 等）在连接中断等场景可能触发未监听错误事件，
// 若不加兜底会抛 uncaughtException 导致主进程崩溃闪退。记录日志并继续运行，
// 失效连接由后续查询错误路径清理。
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err?.message ?? err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason);
});

app.whenReady().then(() => {
  registerIpcHandlers();
  // 背景图协议：读取 userData/background.<ext>，缺失时返回 404
  protocol.handle('yolen-bg', async () => {
    const file = await findBackgroundFile();
    if (!file) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  createMainWindow();

  // macOS 上点击 Dock 图标时若无窗口则重建
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

// macOS 惯例：关闭所有窗口后应用常驻
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
