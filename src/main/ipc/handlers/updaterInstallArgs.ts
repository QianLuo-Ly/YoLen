/**
 * NSIS 静默安装参数构造（electron-builder 26.x assisted installer）。
 *
 * 自动更新要求：下载完成后直接安装并重启、不弹任何向导、安装目录与当前一致。
 * 下面四个参数缺一不可，顺序也是硬约束（见各条说明）：
 *
 * - `/S`：NSIS 静默开关，跳过全部向导页（含「选择安装位置」），
 *   实现「不给用户重新选目录」。
 * - `--force-run`：静默安装默认【装完不启动应用】。electron-builder 的
 *   installSection.nsh 在 assisted 模式下仅当 isForceRun 为真才调用 doStartApp，
 *   缺了它用户只会看到「应用退出、装完、然后什么都没发生」。
 * - `--updated`：标记这是一次覆盖更新。安装器检测到旧进程仍在运行时会留
 *   300ms 让它自行退出（而非直接 kill），并跳过更新场景的向导页；
 *   StartApp 也会给新版带上 --updated 启动参数。
 * - `/D=<目录>`：固定安装目录。NSIS 要求它是命令行最后一个参数，且路径
 *   **不能加引号**（即使含空格）；electron-builder 的 GetDParameter 从完整
 *   命令行里解析 `/D=` 并覆盖注册表中记录的上次安装目录。
 *
 * 抽成独立纯函数：参数拼写/顺序是与外部框架的契约，单测锁死防回退；
 * 同时本文件零依赖（不 import electron），便于直接单测。
 *
 * ⚠️ 参数数组只是契约的一半：调用方 `spawn` 必须带
 * `windowsVerbatimArguments: true`（见 SILENT_INSTALL_SPAWN_OPTIONS）。
 * Node 在 Windows 上默认会对含空格参数自动加双引号，把
 * `/D=C:\Program Files\YoLen` 变成 `"/D=C:\Program Files\YoLen"`；而 NSIS /
 * electron-builder 的 GetDParameter 是「从完整命令行找到 /D= 后取其后所有字符」，
 * 尾部就会多出一个引号，安装目录变成 `C:\Program Files\YoLen"`（错误目录）。
 * perMachine 默认装在 Program Files，路径必然含空格 —— 这个坑必踩。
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
