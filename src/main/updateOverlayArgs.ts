/**
 * 职责：安装阶段「更新中」覆盖窗口的命令行契约（纯函数，零 electron 依赖，便于单测）。
 *
 * 背景：静默安装前主进程必须退出（否则安装器无法覆盖正在运行的 YoLen.exe），
 *       退出后的安装阶段（解压 ~97MB + 新版启动）需要独立进程的窗口告知用户进度。
 *       主进程退出前以 `--yolen-update-overlay` 拉起同可执行文件的第二个实例，
 *       由 `main/index.ts` 最前面识别该标记并走覆盖窗口模式（不取单实例锁、不建主窗口）。
 */

/** 覆盖窗口模式标记（存在即进入覆盖窗口分支） */
export const UPDATE_OVERLAY_FLAG = '--yolen-update-overlay';

const PID_PREFIX = '--yolen-update-pid=';
const VERSION_PREFIX = '--yolen-update-version=';

export interface UpdateOverlayArgs {
  /** 安装器进程号（用于轮询「安装是否结束」）；缺失/非法为 null（调用方走兜底时限） */
  pid: number | null;
  /** 正在安装的版本号（只作展示，可能为空串） */
  version: string;
}

/** 是否为覆盖窗口实例（只看标记是否存在，不解析其它参数） */
export function isUpdateOverlayLaunch(argv: readonly string[]): boolean {
  return argv.includes(UPDATE_OVERLAY_FLAG);
}

/** 构造拉起覆盖窗口的参数（`argv` 不含可执行文件本身，与 `spawn(execPath, args)` 对应）；pid 未知时省略 */
export function buildUpdateOverlayArgs(pid: number | null, version: string): string[] {
  const args = [UPDATE_OVERLAY_FLAG];
  if (pid !== null && Number.isInteger(pid) && pid > 0) args.push(`${PID_PREFIX}${pid}`);
  args.push(`${VERSION_PREFIX}${version}`);
  return args;
}

/** 解析覆盖窗口参数；非法 pid / 超长版本号安全回退（窗口本身不能因此起不来） */
export function parseUpdateOverlayArgs(argv: readonly string[]): UpdateOverlayArgs {
  let pid: number | null = null;
  let version = '';
  for (const arg of argv) {
    if (arg.startsWith(PID_PREFIX)) {
      const value = Number(arg.slice(PID_PREFIX.length));
      // 只认正整数：0 / 负数 / 小数 / 非数字都视为不可用（否则 process.kill 探测恒为「已退出」）
      if (Number.isInteger(value) && value > 0) pid = value;
    } else if (arg.startsWith(VERSION_PREFIX)) {
      version = arg.slice(VERSION_PREFIX.length).trim().slice(0, 32);
    }
  }
  return { pid, version };
}
