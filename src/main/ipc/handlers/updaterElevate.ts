/**
 * 安装器「需要管理员权限」时的提权启动路径。
 *
 * ## 为什么必须单独处理
 *
 * `nsis.perMachine: true`（整机安装，快捷方式写公共桌面/开始菜单）会让 electron-builder
 * 把安装器清单编成 `requestedExecutionLevel: requireAdministrator`。而
 * `child_process.spawn` 底层是 **CreateProcess**，它**不会弹 UAC**：遇到要求提权的映像
 * 直接失败 `ERROR_ELEVATION_REQUIRED`(740)，libuv 归一为 `EACCES`。
 *
 * 现象就是用户看到的 `spawn ...YoLen-1.9.6-setup.exe EACCES` —— 文件存在、哈希校验通过、
 * ACL 给足权限，却怎么也起不来；而手动双击同一个 exe 却能装（双击走 ShellExecute
 * 会自动弹 UAC）。这也是「per-user 包能自动更新、转 perMachine 后突然全挂」的原因：
 * 1.9.2 及更早的安装包清单是 asInvoker，1.9.4 起才是 requireAdministrator。
 *
 * ## 解法
 *
 * 补上 ShellExecute 的 `runas` 谓词。Electron 没有直接暴露 ShellExecuteEx，
 * 唯一不引第三方依赖（如 sudo-prompt / elevate.exe）的入口是 PowerShell 的
 * `Start-Process -Verb RunAs`。代价是用户要确认一次 UAC —— 整机安装的固有成本，
 * 除非把打包配置改回 per-user，否则绕不过去。
 *
 * 为什么不 `shell.openPath(installer)`：它同样走 ShellExecute 能弹 UAC，
 * 但**不能传参数**，`/S /D=<当前目录>` 全丢 —— 会退化成弹向导、且可能装到别的目录。
 */

/** Windows 下 Node 把「拒绝访问 / 需要提权」报成的 errno */
const ELEVATION_ERRNOS = new Set(['EACCES', 'EPERM']);

/**
 * 判断「直接 spawn 安装器」的失败是否属于权限不足（→ 值得改用提权路径重试）。
 *
 * 除了 errno，还要认消息里的 `740`（部分环境 libuv 不归一，直接把 Win32 码带出来）。
 * 不使用这个判定的错误（ENOENT 文件被删、EBUSY 被占用）应当原样报给用户，
 * 用提权重试只会多弹一次 UAC 仍然失败。
 */
export function isElevationRequiredError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && ELEVATION_ERRNOS.has(code)) return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error ?? '');
  return /EACCES|EPERM|ERROR_ELEVATION_REQUIRED|\b740\b/.test(message);
}

/** PowerShell 单引号字面量（唯一需要转义的是单引号本身：' → ''） */
function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * 构造提权启动脚本，并编码为 `powershell.exe -EncodedCommand` 所需的 base64。
 *
 * **返回值是 base64(UTF-16LE) 而不是脚本文本**：`-EncodedCommand` 只接受 base64，
 * 直接塞明文脚本会在 PowerShell 侧解码失败（报「命令行参数无效」之类），
 * 提权链路一次都走不通。与 updaterSignature.buildSignatureCheckScript 同一契约。
 *
 * 三个细节都是坑：
 * 1. `-ArgumentList` 传**一个拼好的字符串**，而不是数组。数组元素在
 *    "有空格是否自动加引号" 这点上随 PowerShell 版本而异（5.1 只做空格 join，
 *    新版有自动引号行为），一旦给 `/D=` 加了引号，NSIS 的 GetDParameter 会把尾部引号
 *    吃进安装目录（装到 `C:\Program Files\YoLen"`）。单字符串则是原样透传给
 *    ShellExecuteEx 的 lpParameters —— 与 `SILENT_INSTALL_SPAWN_OPTIONS.
 *    windowsVerbatimArguments` 是同一个约束的另一面。
 * 2. 用 `-PassThru | Out-Null` 而非 `-Wait`：安装器 `--force-run` 会拉起新版并常驻，
 *    `-Wait` 会把提权脚本连同本应用一起卡住。
 * 3. 结果用 `OK` / `ERR|<HResult>|<base64 消息>` 单行回传：`Start-Process` 失败以异常抛出，
 *    光看退出码分不清「用户点否」和「环境不支持提权」。
 *    **消息必须走 base64**：PowerShell 重定向到管道的 stdout 用控制台代码页（中文系统 GBK），
 *    Node 侧按 UTF-8 解码会得到一屏乱码（实测 `ERR|-2146233079|���ڳ���...`）；
 *    转 base64 后只剩 ASCII，编码问题彻底消失。
 */
export function buildElevatedLaunchScript(exePath: string, args: readonly string[]): string {
  const commandLine = args.join(' ');
  const argList = args.length ? ` -ArgumentList ${psLiteral(commandLine)}` : '';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  Start-Process -FilePath ${psLiteral(exePath)}${argList} -Verb RunAs -PassThru | Out-Null`,
    "  'OK'",
    '} catch {',
    '  $m = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Exception.Message))',
    "  'ERR|' + [string]$_.Exception.HResult + '|' + $m",
    '  exit 1',
    '}'
  ].join('\n');
  // -EncodedCommand 要求 UTF-16LE base64（PowerShell 全版本一致）
  return Buffer.from(script, 'utf16le').toString('base64');
}


export interface ElevatedLaunchResult {
  ok: boolean;
  /** 用户在 UAC 对话框点了「否」（区别于环境不支持提权） */
  cancelled?: boolean;
  error?: string;
}

/** ERROR_CANCELLED(1223) 的 HResult：有符号十进制 / 十六进制 / 无符号十进制三种写法都认 */
const UAC_CANCELLED_CODES = new Set(['-2147023673', '0x800704c7', '2147943623']);

/**
 * 解析提权脚本输出。
 *
 * 空输出（PowerShell 存在但被策略限制、或根本没跑起来）不能当成成功 ——
 * 那会让应用以为「安装器已启动」然后退出，用户看到应用消失但什么都没装上。
 */
export function parseElevatedLaunchOutput(stdout: string): ElevatedLaunchResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.includes('OK')) return { ok: true };
  const errLine = [...lines].reverse().find((line) => line.startsWith('ERR|'));
  if (!errLine) {
    return { ok: false, error: '提权启动未返回结果（PowerShell 可能被策略限制或不可用）' };
  }
  const [, hresult = '', ...rest] = errLine.split('|');
  const message = decodeMessage(rest.join('|'));
  const code = hresult.trim().toLowerCase();
  const cancelled = UAC_CANCELLED_CODES.has(code) || /取消|cancel/i.test(message);
  if (cancelled) {
    return { ok: false, cancelled: true, error: '已取消管理员授权（UAC），更新未安装' };
  }
  return { ok: false, error: message || '以管理员权限启动安装器失败' };
}

/**
 * base64(UTF-8) 解出 PowerShell 的异常消息。
 * 解不出来（老版本脚本 / 非预期输出）时原样返回，至少还能看到点东西。
 */
function decodeMessage(encoded: string): string {
  const text = encoded.trim();
  if (!text) return '';
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
    // 明显不是 base64 的内容（含空格/中文原样消息）保持原样
    if (!decoded || decoded.includes('\uFFFD')) return text;
    return decoded;
  } catch {
    return text;
  }
}
