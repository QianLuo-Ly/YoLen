import { app, shell, type BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'path';
import { lazyRequire } from '../../lazyRequire';
import { proxyFetch } from '../../proxy';
import { messageOf } from '@shared/utils';
import { assertSafeRequestUrl } from '../security/trust';
import { buildSignatureCheckScript } from './updaterSignature';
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
 * 更新策略（完整安装包）：
 * - 检查：拉取 version.json 比对 semver（仓库文件，改版本号 + push 即生效）
 * - 下载：流式下载完整安装包到 userData/updates/（sha512 完整性校验）
 * - 安装：Authenticode 校验 → 运行 NSIS 安装器 → 退出本进程（安装器装完自动运行新版）
 *
 * 发版流程（已装旧版软件即可检查到新版本）：
 *   1. 改 package.json 版本号 + 更新 CHANGELOG.md
 *   2. npm run build:win（生成 dist/YoLen-{version}-setup.exe）
 *   3. node scripts/release.mjs --notes "..."（更新 version.json）
 *   4. 上传安装包到 Gitee Release（tag=v{version}）
 *   5. git push 仓库（version.json 生效 → 已装软件点击检查更新即可发现新版本）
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

/** 本次会话已下载的完整安装包路径（installUpdate 白名单：只认主进程自己下载的产物） */
let downloadedInstaller: string | null = null;
/** 正在下载标记：防重复点击并发下载 */
let downloading = false;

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
 * 下载新版本完整安装包（流式下载 + 进度推送 + sha512 校验）。
 * 检查与下载共用 version.json 作为单一事实源。
 * 任何失败都会推送 error 事件，不抛异常。
 */
export async function downloadUpdate(win: BrowserWindow): Promise<UpdateDownloadResult> {
  if (downloading) {
    return { ok: false, error: '已有下载任务进行中，请稍候' };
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
    emitProgress(win, {
      status: 'done',
      received: fileStat.size,
      total: fileStat.size,
      percent: 100,
      path: targetPath
    });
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
 * 安装更新（完整安装包，B 档无证书）：
 * 打开本次会话下载的安装包，并稍后退出应用。
 * 先启动安装器，再退出本进程：避免 YoLen.exe 被占用导致 NSIS 覆盖文件失败；
 * NSIS 安装器默认 runAfterFinish=true，安装完成会自动运行新版。
 * 仅接受主进程 downloadUpdate 记录的路径，渲染层无法指定任意路径（防滥用）。
 */
export async function installUpdate(): Promise<UpdateDownloadResult> {
  if (!downloadedInstaller) {
    return { ok: false, error: '尚未下载更新' };
  }
  try {
    // 独立信任锚：安装前 Authenticode 签名校验（无效签名拒绝，未签名 B 档放行）
    await verifyInstallerSignature(downloadedInstaller);
    const error = await shell.openPath(downloadedInstaller);
    if (error) return { ok: false, error };
    // 安装器进程已启动：短暂缓冲后退出应用（覆盖安装需要旧进程先退出）
    setTimeout(() => app.quit(), 800);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: messageOf(e) };
  }
}
