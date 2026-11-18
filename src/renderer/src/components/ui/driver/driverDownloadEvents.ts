/**
 * 驱动下载进行中提示的事件通道（与 DriverDownloadModal 组件解耦，
 * 组件文件只导出组件以符合 react-refresh 规则）。
 */

/** 驱动下载进行中事件（detail: 驱动显示名）；派发后全局 Modal 显示「正在下载」 */
export const DRIVER_DOWNLOADING_EVENT = 'yolen:driver-downloading';
/** 驱动下载结束事件（成功/失败都派发，关闭提示框） */
export const DRIVER_DOWNLOAD_DONE_EVENT = 'yolen:driver-download-done';

/**
 * 进行中的下载计数。提示框是全局单例，调用方分布在多个模块
 * （设置页驱动行 / 数据库模块的「下载驱动」菜单），并发时先完成的
 * 下载不能把另一个还在进行的提示关掉——结束事件只在最后一个完成后派发。
 */
let activeDownloads = 0;

/** 通知下载开始（detail: 驱动显示名） */
export function notifyDriverDownloading(name: string): void {
  activeDownloads += 1;
  window.dispatchEvent(new CustomEvent(DRIVER_DOWNLOADING_EVENT, { detail: name }));
}

/** 通知下载结束（成功/失败均调用；计数归零才真正关闭提示框） */
export function notifyDriverDownloadDone(): void {
  activeDownloads = Math.max(0, activeDownloads - 1);
  if (activeDownloads === 0) window.dispatchEvent(new CustomEvent(DRIVER_DOWNLOAD_DONE_EVENT));
}
