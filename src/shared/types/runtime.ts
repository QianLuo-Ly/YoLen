/** preload 通过 contextBridge 暴露给渲染进程的运行时信息 */
export interface RuntimeInfo {
  /** Node 平台标识符（win32 / darwin / linux），展示前须映射为可读名称 */
  platform: string;
  /** CPU 架构（x64 / arm64 / ia32），与 platform 一起用于展示，勿用于逻辑判断 */
  arch: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
}
