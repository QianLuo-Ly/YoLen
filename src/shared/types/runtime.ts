/** preload 通过 contextBridge 暴露给渲染进程的运行时信息 */
export interface RuntimeInfo {
  platform: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
}
