/**
 * 职责：NSIS 静默安装参数构造（electron-builder 26.x assisted installer）。
 * 约束：四个参数缺一不可，顺序是硬约束：
 * - `/S` 跳过全部向导页（含「选择安装位置」）；
 * - `--force-run` 让装完仍拉起新版（assisted 模式缺它则装完什么都不发生）；
 * - `--updated` 标记覆盖更新，安装器会留 300ms 让旧进程自行退出；
 * - `/D=<目录>` 必须是最后一个参数且路径**不加引号**（NSIS 从完整命令行解析）。
 * 陷阱：参数数组只是契约的一半——调用方 spawn 必须带 `windowsVerbatimArguments: true`
 *       （见 SILENT_INSTALL_SPAWN_OPTIONS）。否则 Node 自动加双引号，NSIS 解析出的目录
 *       带尾部引号。perMachine 装在 Program Files，路径必然含空格，此坑必踩。
 * 本文件零依赖（不 import electron），便于直接单测锁死参数契约。
 */
export function buildSilentInstallArgs(installDir: string): string[] {
  return ['/S', '--force-run', '--updated', `/D=${installDir}`];
}

/**
 * 启动安装器时的 spawn 选项。与 buildSilentInstallArgs 是同一份契约的下半部分，
 * 必须一起用（单测锁死，防止只改参数数组、忘了 spawn 层的引号行为）。
 *
 * windowsVerbatimArguments=true：参数原样拼进命令行，不自动加引号/转义，
 * `/D=` 之后的所有字符才会是干净的安装目录。exe 路径由 CreateProcess 的
 * lpApplicationName 单独指定，含空格也能启动（实测：userData 路径带空格时正常）。
 */
export const SILENT_INSTALL_SPAWN_OPTIONS = {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
  windowsVerbatimArguments: true
} as const;
