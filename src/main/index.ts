import { app, BrowserWindow } from 'electron';
import { createMainWindow } from './window';
import { registerIpcHandlers } from './ipc';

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
