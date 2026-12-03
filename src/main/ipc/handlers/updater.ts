import { app, shell, type BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'path';
import { lazyRequire } from '../../lazyRequire';
import { proxyFetch } from '../../proxy';
import { messageOf } from '@shared/utils';
import { assertSafeRequestUrl } from '../security/trust';
import { buildSignatureCheckScript } from './updaterSignature';
import { buildSilentInstallArgs, SILENT_INSTALL_SPAWN_OPTIONS } from './updaterInstallArgs';
import {
  buildElevatedLaunchScript,
  isElevationRequiredError,
  parseElevatedLaunchOutput
} from './updaterElevate';
import {
  IpcChannels,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type UpdateDownloadResult
} from '@shared/types';

/**
 * 更新清单地址：Gitee 公开仓库根目录 version.json 的 raw 直链。
 * 仓库：https://gitee.com/YoLen_Ly/yolen（公开，默认分支 master）
 *
 * version.json 是【检查更新 + 下载更新】的单一事实源：
 *   {
 *     "version": "1.7.1",
 *     "notes": "更新说明",
 *     "url": "完整安装包直链",
 *     "sha512": "安装包 base64 校验值"
 *   }
 *
 * 更新策略（完整安装包，全程自动、无需用户点击）：
 * - 检查：拉取 version.json 比对 semver（仓库文件，改版本号 + push 即生效）
 * - 下载：流式下载完整安装包到 userData/updates/（sha512 完整性校验）
 * - 安装：下载完成后主进程自动触发 —— Authenticode 校验 → 静默运行 NSIS 安装器
 *   （/S --force-run --updated /D=<当前目录>）→ 退出本进程 → 安装器装完自动运行新版。
 *   `/S` 跳过全部向导页（含目录选择）；`/D` 把目录固定为当前安装目录；
 *   `--force-run` 让静默安装结束仍拉起新版（否则装完不启动应用）。
 *   spawn 必须带 `windowsVerbatimArguments: true`，否则 Node 会给含空格的 `/D=` 自动加引号，
 *   NSIS 会装到带尾部引号的错误目录（详见 updaterInstallArgs.ts）。
 *   **安装包清单是 requireAdministrator**（nsis.perMachine=true）：CreateProcess 不弹 UAC、
 *   直接报 EACCES，因此失败后要改走 ShellExecute runas 提权（详见 updaterElevate.ts）。
 *
 * 发版流程（已装旧版软件即可检查到新版本）：
 *   1. 改 package.json 版本号 + 更新 CHANGELOG.md
 *   2. npm run build:win（生成 dist/YoLen-{version}-setup.exe）
 *   3. node scripts/release.mjs --notes "..."（更新 version.json）
 *   4. 上传安装包到 Gitee Release（tag=v{version}）
 *   5. git push 仓库（version.json 生效 → 已装软件下次启动自动检查到新版本并更新）
 */

/** 延迟加载 semver（版本比对首次用到时才 require，不随主进程启动加载） */
function loadSemver(): typeof import('semver') {
  return lazyRequire<typeof import('semver')>('semver');
}

const UPDATE_MANIFEST_URL = 'https://gitee.com/YoLen_Ly/yolen/raw/master/version.json';
/** 默认发布页：从清单地址推导 Gitee releases 页（version.json 未提供 url 时兜底） */
const DEFAULT_RELEASE_PAGE = UPDATE_MANIFEST_URL.replace(
  /\/raw\/[^/]+\/version\.json$/,
  '/releases'
);

/**
 * 更新包下载地址的受信主机白名单（匹配规则：完全相同，或为其子域）。
 *
 * 为什么需要它：`sha512` 与 `url` 来自**同一份** version.json。若清单被篡改（仓库权限失守 /
 * 中间人拿到推送权限），攻击者可以同时替换「下载地址」和「哈希值」，sha512 校验就变成了
 * 自我背书 —— 唯一还能起作用的是「这个包不该来自别处」这条约束。
 *
 * 发布渠道变更（换成 GitHub Releases / 自有 CDN）时，在这里追加主机名即可；
 * 只写裸域名（`example.com`），子域自动覆盖（`dl.example.com` 通过）。
 */
const ALLOWED_UPDATE_HOSTS = ['gitee.com'];

/**
 * 校验更新包下载地址：HTTPS + 受信主机。
 * 与 `assertSafeRequestUrl` 是纵深关系 —— 后者管协议族（防 file:/gopher:），这里管「谁」。
 */
export function assertTrustedUpdateUrl(rawUrl: string): string {
  const safe = assertSafeRequestUrl(rawUrl, 'http');
  const parsed = new URL(safe);
  if (parsed.protocol !== 'https:') {
    throw new Error('更新包下载地址必须使用 HTTPS（已拒绝明文 HTTP 地址）');
  }
  const trusted = ALLOWED_UPDATE_HOSTS.some(
    (host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`)
  );
  if (!trusted) {
    throw new Error(
      `更新包下载地址不在受信域名内（${parsed.hostname}）：版本清单可能已被篡改，请联系发布者确认`
    );
  }
  return safe;
}
/** 检查超时：10 秒（启动静默检查不阻塞、失败自动降级） */
const CHECK_TIMEOUT_MS = 10_000;
/** 整包下载总超时：30 分钟（Gitee 附件直链，安装包 90MB 级，网络差时留足余量） */
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
/** 整包下载空闲超时：5 分钟无数据到达视为网络挂起（优于总超时：慢速下载不误杀） */
const IDLE_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/** version.json 结构（字段容错：version 必填合法 semver，其余可选） */
interface VersionManifest {
  version?: unknown;
  notes?: unknown;
  url?: unknown;
  sha512?: unknown;
}

type ManifestResult = { ok: true; manifest: VersionManifest } | { ok: false; error: string };

/**
 * 拉取版本清单（带 cache-busting 防 Gitee CDN 缓存旧内容）。
 * 返回 { ok: true, manifest } 或 { ok: false, error }；不抛异常。
 */
async function fetchVersionManifest(): Promise<ManifestResult> {
  try {
    // 统一出网入口：企业内网须经代理才能访问外部更新清单（此前用 net.fetch 走 Chromium
    // 网络栈，与 API/驱动的出网路径不一致，代理配置对二者之一必然失效）
    const response = await proxyFetch(`${UPDATE_MANIFEST_URL}?t=${Date.now()}`, {
      // 显式禁缓存：Gitee raw 直链有 CDN 缓存，刚 push 的新清单可能被旧内容命中
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    if (!response.ok) {
      return { ok: false, error: `版本服务器响应异常（HTTP ${response.status}）` };
    }
    const manifest = (await response.json()) as VersionManifest;
    if (typeof manifest.version !== 'string' || !loadSemver().valid(manifest.version.trim())) {
      return { ok: false, error: '版本清单格式不正确（缺少合法的 version 字段）' };
    }
    return { ok: true, manifest };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/**
 * 打开更新下载页（系统默认浏览器）。
 * 仅允许 http/https 目标，防渲染层被攻陷后借 openExternal 打开任意协议
 * （file://、smb:// 等）造成危害。
 */
export function openUpdatePage(url: string): Promise<void> {
  const safeUrl = assertSafeRequestUrl(url, 'http');
  return shell.openExternal(safeUrl);
}

/**
 * 检查更新。
 * 拉取 version.json 比对（仓库文件，改版本号 + push 即生效，已装软件立即可检查到）。
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  const fetched = await fetchVersionManifest();
  if (fetched.ok) {
    const { version, notes, url } = fetched.manifest;
    const latestVersion = (version as string).trim();
    const hasUpdate = loadSemver().gt(latestVersion, currentVersion);
    return {
      ok: true,
      hasUpdate,
      currentVersion,
      // 无更新时 latestVersion 规整为当前版本：远端清单可能落后于本地（未发布构建），
      // 避免把比当前更低的版本号展示为「已是最新版本 vX.X.X」造成误导
      latestVersion: hasUpdate ? latestVersion : currentVersion,
      notes: typeof notes === 'string' ? notes : undefined,
      url: typeof url === 'string' && url ? url : DEFAULT_RELEASE_PAGE
    };
  }
  return {
    ok: false,
    hasUpdate: false,
    currentVersion,
    latestVersion: '',
    error: fetched.error
  };
}

/** 本次会话已下载的完整安装包路径（安装白名单：只认主进程自己下载的产物） */
let downloadedInstaller: string | null = null;
/** 正在下载标记：防重复点击并发下载 */
let downloading = false;
/** 正在安装标记：防自动链路与手动重试（重新下载后自动安装）同时启动两个安装器 */
let installing = false;
/** 等待用户确认 UAC 的上限：对话框可能长时间无人理会，给足余量再判超时 */
const ELEVATION_WAIT_TIMEOUT_MS = 180_000;

/** 向发起下载的窗口推送进度事件 */
function emitProgress(win: BrowserWindow | null, payload: UpdateDownloadProgress): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, payload);
  }
}

/**
 * 流式计算文件 sha512（base64）。
 *
 * 安装包 90MB 级：`readFile` 会把整包读进内存再交给 hash，峰值等于「文件大小 + 哈希器」，
 * 在弱机上是一次无谓的内存尖峰（AGENTS.md §5.1「大文件流式处理」，与响应体流式读取同一条守则）。
 * 分块喂 hash 后峰值只剩一个 64KB 级的读缓冲。
 *
 * 读流失败（文件被杀软隔离/删除）会在 'error' 上拒绝，由调用方清理半成品并按校验失败处理。
 */
function hashFileSha512(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

/**
 * 流式下载到文件 + sha512 校验。
 * - 双超时：总超时兜底 + 空闲超时（每收到数据重置，慢速下载不误杀）
 * - 完成后校验 sha512（必填）与实际字节数（期望 size 已知时）
 * 失败时清理半成品文件并抛错。
 */
async function streamDownloadToFile(
  url: string,
  targetPath: string,
  expectedSha512: string,
  expectedSize: number | null,
  win: BrowserWindow | null,
  timeoutMs: number
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  await rm(targetPath, { force: true });

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const totalTimer = setTimeout(abort, timeoutMs);
  let idleTimer: NodeJS.Timeout | null = null;
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(abort, IDLE_DOWNLOAD_TIMEOUT_MS);
  };
  armIdle();
  try {
    // 统一出网入口（安装包 90MB 级：代理链路上同样受空闲超时与 sha512 校验保护）
    const response = await proxyFetch(url, { signal: controller.signal });
    if (!response.ok || !response.body) {
      throw new Error(`下载失败：HTTP ${response.status}`);
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0);
    const total = expectedSize ?? contentLength;
    const reader = response.body.getReader();
    const file = await open(targetPath, 'w');
    let received = 0;
    // 进度推送节流：每 chunk 一条 IPC 属于高频小事件，≥100ms 才发一次（§5.5 IPC 聚合）
    let lastEmitAt = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await file.write(value);
        received += value.length;
        armIdle(); // 收到数据：重置空闲超时
        const now = Date.now();
        if (now - lastEmitAt >= 100) {
          lastEmitAt = now;
          emitProgress(win, {
            status: 'downloading',
            received,
            total,
            percent: total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0
          });
        }
      }
      await file.close();
    } catch (error) {
      // 中止底层 HTTP 连接：catch 时 totalTimer/idleTimer 尚未被 finally 清理之外的
      // 机制触发（写盘失败/读流出错时定时器可能还挂着很久），不 abort 的话
      // 90MB 级响应的 socket 会滞留到服务端超时；reader.cancel 由 abort 联动触发
      controller.abort();
      await file.close().catch(() => {});
      // 中断/异常：清理半成品文件，避免下次下载被残留文件干扰
      await rm(targetPath, { force: true }).catch(() => {});
      throw error;
    }

    // 字节数校验：期望值已知时实际字节必须一致（防静默截断）
    if (expectedSize !== null && received !== expectedSize) {
      await rm(targetPath, { force: true }).catch(() => {});
      throw new Error(`下载不完整（已接收 ${received} / ${expectedSize} 字节），已删除，请重试`);
    }
    // 完整性校验：sha512 必须匹配（下载物唯一信任锚）；流式哈希，不把整包读进内存
    const digest = await hashFileSha512(targetPath);
    if (digest !== expectedSha512) {
      await rm(targetPath, { force: true }).catch(() => {});
      throw new Error('下载内容完整性校验失败（sha512 不匹配），已删除，请重试');
    }
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

/**
 * 清理 updates 目录里其它版本的安装包（每个 ~93MB）。
 *
 * 历史版本不会自动消失：每次更新留一份，一年下来就是上 GB 的隐形占用
 * （实测某台机器堆了 1.7.0~1.9.6 共 10 份、近 1GB）。只保留本次要装的那个，
 * 清理失败（文件被占用 / 权限不足）不影响更新主流程，逐个吞掉错误。
 */
export async function pruneOldInstallers(dir: string, keepPath: string): Promise<void> {
  try {
    const names = await readdir(dir);
    await Promise.all(
      names
        .filter((name) => /^YoLen-.+-setup\.exe$/i.test(name) && join(dir, name) !== keepPath)
        .map((name) => rm(join(dir, name), { force: true }).catch(() => {}))
    );
  } catch {
    // 目录不存在 / 无法枚举：静默跳过
  }
}

/**
 * 启动时清空下载目录里的安装包（升级成功后的收尾）。
 *
 * 成功路径上安装包正被安装器进程占用，本进程删不掉；而安装器装完会拉起新版，
 * 所以「新版本启动时删」是唯一能覆盖成功路径的时机（含用户拒绝 UAC 后残留、
 * 以及历史版本堆积）。失败路径不依赖这里 —— 那时当场就删了。
 */
export function cleanupUpdateDir(): Promise<void> {
  return pruneOldInstallers(join(app.getPath('userData'), 'updates'), '');
}

/**
 * 丢弃已下载的安装包。失败路径必须调用：宁可重试时重新下载，也不在磁盘上留 90MB 残留。
 * 删除失败（文件被占用）不阻断错误上报 —— 下次启动的 cleanupUpdateDir 还会再试一次。
 */
async function discardInstaller(): Promise<void> {
  const target = downloadedInstaller;
  downloadedInstaller = null;
  if (!target) return;
  await rm(target, { force: true }).catch(() => {});
}

/**
 * 下载新版本完整安装包（流式下载 + 进度推送 + sha512 校验）。
 * 检查与下载共用 version.json 作为单一事实源。
 * 任何失败都会推送 error 事件，不抛异常。
 */
export async function downloadUpdate(win: BrowserWindow): Promise<UpdateDownloadResult> {
  if (downloading) {
    return { ok: false, error: '已有下载任务进行中，请稍候' };
  }
  // 安装器已启动时禁止再下载：目标路径是同一个 exe，覆盖会破坏安装器正在读取的文件
  if (installing) {
    return { ok: false, error: '正在安装更新，请稍候' };
  }
  downloading = true;
  try {
    const fetched = await fetchVersionManifest();
    if (!fetched.ok) throw new Error(fetched.error);
    const { version, url, sha512 } = fetched.manifest;
    const latestVersion = (version as string).trim();
    const currentVersion = app.getVersion();
    // 下载前校验：清单版本必须高于当前版本（防对「已是最新」状态误点下载/清单回退时下载旧包）
    if (!loadSemver().gt(latestVersion, currentVersion)) {
      throw new Error(`当前已是最新版本（v${currentVersion}），无需下载`);
    }
    if (typeof url !== 'string' || !url) throw new Error('版本清单缺少下载地址');
    if (typeof sha512 !== 'string' || !sha512) {
      throw new Error('版本清单缺少 sha512 完整性信息，已拒绝下载（来源不可信）');
    }
    // HTTPS + 受信主机：清单与哈希同源，地址来源是哈希之外仅剩的一道约束（见 assertTrustedUpdateUrl）
    const safeUrl = assertTrustedUpdateUrl(url);
    // 下载到 userData/updates/（安装包统一管理，覆盖式下载先清残留）
    const targetPath = join(app.getPath('userData'), 'updates', `YoLen-${latestVersion}-setup.exe`);
    await streamDownloadToFile(safeUrl, targetPath, sha512, null, win, DOWNLOAD_TIMEOUT_MS);

    downloadedInstaller = targetPath;
    const fileStat = await stat(targetPath);
    // 旧版本安装包不再需要：只留本次要装的，避免 updates 目录逐年膨胀到 GB 级。
    // 必须 await：应用在安装器启动后 800ms 就退出了，fire-and-forget 的删除会被截断
    await pruneOldInstallers(dirname(targetPath), targetPath);
    emitProgress(win, {
      status: 'done',
      received: fileStat.size,
      total: fileStat.size,
      percent: 100,
      path: targetPath
    });
    // 下载完成即自动静默安装并重启，无需用户点击（需求：下完直接装、直接重启）。
    // 不 await：让本 IPC 立即返回，进度事件 done → installing 的顺序不被打断；
    // 安装失败由其内部推送 install-error，应用不退出，用户可在「关于」页重试。
    void launchSilentInstall(win);
    return { ok: true };
  } catch (error) {
    const message = messageOf(error);
    emitProgress(win, {
      status: 'error',
      received: 0,
      total: 0,
      percent: 0,
      error: message
    });
    return { ok: false, error: message };
  } finally {
    downloading = false;
  }
}

/**
 * Authenticode 数字签名校验（Windows，完整安装包安装前调用）：
 * - 签名有效（Valid）：放行（持有有效证书的发布渠道）
 * - 未签名（NotSigned）：当前 B 档发布（无证书）的常态，放行但告警（信任锚退化为 sha512 完整性）
 * - 其余明确状态（HashMismatch / Invalid / UnknownError）：签名存在但不合法 → 拒绝安装
 * - 脚本无输出 / PowerShell 不可用：视为「无法验证」→ 降级为仅依赖 sha512（同环境不可用策略）
 *
 * 校验脚本经 -EncodedCommand 传入（见 updaterSignature.ts）：路径不再依赖环境变量与命令行
 * 解析两个易损通道 —— 旧实现经 $env:YOLEN_INSTALLER 传递时曾出现间歇性变量缺失，
 * 表现为「校验失败（未知状态）」误拒安装（2026-10-08 本机更新 1.8.0 时定位）。
 */
async function verifyInstallerSignature(exePath: string): Promise<void> {
  if (process.platform !== 'win32') return;
  // 文件存在性预检：文件被杀毒软件隔离/清理时给出可操作提示，而非误报签名问题
  try {
    await stat(exePath);
  } catch {
    throw new Error('安装包文件不存在（可能被杀毒软件隔离或已清理），请重新下载更新');
  }
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  try {
    // 不传 env：子进程继承当前环境即可，避免再构造/传递自定义环境对象
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', buildSignatureCheckScript(exePath)],
      { timeout: 15_000, windowsHide: true }
    );
    const status = stdout.trim();
    if (status === 'Valid') return;
    if (status === 'NotSigned') {
      console.warn('[updater] 安装包未签名（B 档发布），已按 sha512 完整性放行');
      return;
    }
    // 无输出：脚本执行了但未产出状态（环境异常），按「无法验证」降级放行（信任锚本就是 sha512）
    if (!status) {
      console.warn(
        '[updater] 数字签名校验未返回结果，降级为仅依赖 sha512 完整性:',
        stderr.slice(0, 300)
      );
      return;
    }
    throw new Error(`安装包数字签名校验失败（${status}），已拒绝安装`);
  } catch (error) {
    if (error instanceof Error && error.message.includes('数字签名校验失败')) throw error;
    // PowerShell 不可用等环境问题：回退为仅 sha512 校验（不阻断 B 档更新流程）
    console.warn('[updater] Authenticode 校验不可用，仅依赖 sha512 完整性:', messageOf(error));
  }
}

/**
 * 直接以当前进程的权限启动安装器（CreateProcess）。
 * 安装包清单是 asInvoker（per-user 打包）或本进程已提权时，这条路就够了。
 *
 * 等待 `spawn` 事件再返回：Node 对「文件不存在 / 被杀软清理」不会同步抛错，
 * 只发 error 事件；不确认就退出应用会导致「装也没装、应用却没了」。
 */
async function spawnInstallerDetached(installer: string, args: string[]): Promise<void> {
  const child = spawn(installer, args, SILENT_INSTALL_SPAWN_OPTIONS);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  child.unref(); // 脱离父进程：应用退出后安装器继续运行
}

/**
 * 以管理员权限启动安装器（ShellExecute 的 runas 谓词，经 PowerShell 调用）。
 *
 * 仅作为 `spawnInstallerDetached` 因权限失败时的兜底：perMachine 安装包的清单是
 * `requireAdministrator`，CreateProcess 不弹 UAC、直接返回 740（Node 侧 EACCES）。
 * 详见 updaterElevate.ts 的成因说明。
 *
 * 用户确认 UAC 后本函数才返回 —— 调用方据此才退出应用，避免「提示都没出现进程就没了」。
 */
async function spawnInstallerElevated(installer: string, args: string[]): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        // 构建函数已按 -EncodedCommand 契约编码为 base64(UTF-16LE)，此处不要再包一层
        buildElevatedLaunchScript(installer, args)
      ],
      { timeout: ELEVATION_WAIT_TIMEOUT_MS, windowsHide: true }
    );
    const parsed = parseElevatedLaunchOutput(stdout);
    if (!parsed.ok) throw new Error(parsed.error ?? '以管理员权限启动安装器失败');
  } catch (error) {
    // 脚本 catch 分支带 exit 1，execFile 因此 reject —— 但 stdout 仍挂在 error 上，
    // 用户点「否」的信息只在那里，必须取出来解析，否则把「取消授权」报成执行失败
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string' && stdout.trim()) {
      const parsed = parseElevatedLaunchOutput(stdout);
      if (!parsed.ok)
        throw new Error(parsed.error ?? '以管理员权限启动安装器失败', { cause: error });
      return;
    }
    if ((error as { killed?: unknown }).killed) {
      throw new Error('等待管理员授权（UAC）超时，更新未安装；可在「设置 → 关于」重试', {
        cause: error
      });
    }
    throw new Error(`无法以管理员权限启动安装器：${messageOf(error)}`, { cause: error });
  }
}

/**
 * 启动静默安装并退出本进程（自动更新链路最后一环）。
 *
 * 只由 downloadUpdate 在下载完成后调用，没有第二个人口（渲染层无法触发安装，
 * 也就无法指定任意路径）。installing 标记防重复启动两个安装器。
 *
 * 「不留安装包」的收尾分两条路径：失败当场删（见 discardInstaller），
 * 成功时文件正被安装器占用、只能交给下一次启动的 cleanupUpdateDir。
 *
 * 先启动安装器、稍后退出本进程：避免 YoLen.exe 被占用导致 NSIS 覆盖文件失败。
 */
async function launchSilentInstall(win: BrowserWindow | null): Promise<UpdateDownloadResult> {
  // 开发环境（未打包，直接跑 electron.exe）禁止静默安装：
  // app.getPath('exe') 指向 node_modules/electron/dist/electron.exe，
  // /D= 会把安装目录写错，且静默覆盖会破坏开发机文件。
  if (!app.isPackaged) {
    const error = '开发环境不执行自动安装（仅打包后生效）';
    // 手动触发「立即更新」时也要给出失败反馈，否则界面会卡在假的「安装中」
    emitProgress(win, { status: 'install-error', received: 0, total: 0, percent: 0, error });
    await discardInstaller();
    return { ok: false, error };
  }
  if (installing) return { ok: true }; // 已有安装器在跑：幂等返回，不重复 spawn
  if (!downloadedInstaller) return { ok: false, error: '尚未下载更新' };
  installing = true;
  const installer = downloadedInstaller;
  try {
    // 独立信任锚：安装前 Authenticode 签名校验（无效签名拒绝，未签名 B 档放行）
    await verifyInstallerSignature(installer);
    emitProgress(win, {
      status: 'installing',
      received: 0,
      total: 0,
      percent: 100,
      path: installer
    });

    if (process.platform === 'win32') {
      // 安装目录 = 当前 exe 所在目录；/D 固定它，覆盖注册表记录也保证「目录不变」
      const args = buildSilentInstallArgs(dirname(app.getPath('exe')));
      try {
        // spawn 选项与参数数组是同一份 NSIS 契约（windowsVerbatimArguments 防止
        // Node 自动给含空格的 /D= 加引号，见 updaterInstallArgs.ts）
        await spawnInstallerDetached(installer, args);
      } catch (error) {
        if (!isElevationRequiredError(error)) throw error;
        // perMachine 安装包清单为 requireAdministrator：CreateProcess 不弹 UAC，
        // 只会返回 EACCES。改走 ShellExecute runas（用户需确认一次 UAC）。
        emitProgress(win, {
          status: 'elevating',
          received: 0,
          total: 0,
          percent: 100,
          path: installer
        });
        await spawnInstallerElevated(installer, args);
      }
    } else {
      // 非 Windows 分发为 dmg/AppImage，无 NSIS 静默参数，沿用系统打开方式
      const error = await shell.openPath(installer);
      if (error) throw new Error(error);
    }
    // 安装器已启动：短暂缓冲后退出应用（覆盖安装需要旧进程先退出）；
    // --force-run 保证安装器装完自动拉起新版，即用户要的「安装并重启」。
    setTimeout(() => app.quit(), 800);
    return { ok: true };
  } catch (e) {
    installing = false;
    const message = messageOf(e);
    // 失败即弃包：不让 90MB 安装包留在磁盘上（重试会重新下载并校验）
    await discardInstaller();
    emitProgress(win, {
      status: 'install-error',
      received: 0,
      total: 0,
      percent: 0,
      error: message
    });
    return { ok: false, error: message };
  }
}
