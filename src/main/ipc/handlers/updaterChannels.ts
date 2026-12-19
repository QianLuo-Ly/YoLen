/**
 * 更新通道解析（纯函数，无 Electron 依赖，便于单测）。
 *
 * 主通道 GitHub（源码仓库 + Releases），失败回退 Gitee 备用镜像（国内可达性兜底）。
 *
 * 兼容约束（≤1.10.3 的已安装客户端）：
 * - 旧客户端的清单地址写死为 Gitee raw，下载域名白名单只有 gitee.com；
 * - 所以 version.json 的 `url` 字段必须继续指向 Gitee 附件（旧客户端唯一认的地址），
 *   `githubUrl` 是新增字段，新客户端优先走它、失败再回退 `url`；
 * - 发版脚本必须同时产出两个地址并同时 push 到 GitHub 主仓与 Gitee 备用仓。
 */

/** 版本清单来源（顺序 = 优先级）：GitHub raw 主通道 → Gitee raw 备用 */
export const UPDATE_MANIFEST_SOURCES = [
  {
    name: 'GitHub',
    url: 'https://raw.githubusercontent.com/QianLuo-Ly/YoLen/main/version.json'
  },
  {
    name: 'Gitee',
    url: 'https://gitee.com/YoLen_Ly/yolen/raw/master/version.json'
  }
] as const;

/** 默认发布页（清单未提供下载地址时的兜底） */
export const DEFAULT_RELEASE_PAGE = 'https://github.com/QianLuo-Ly/YoLen/releases';

/**
 * 更新包下载地址的受信主机白名单（匹配规则：完全相同，或为其子域）。
 *
 * 为什么需要它：`sha512` 与下载地址来自**同一份** version.json。若清单被篡改（仓库权限失守 /
 * 中间人拿到推送权限），攻击者可以同时替换「下载地址」和「哈希值」，sha512 校验就变成了
 * 自我背书 —— 唯一还能起作用的是「这个包不该来自别处」这条约束。
 *
 * `githubusercontent.com` 覆盖 GitHub Release 重定向后的资源域
 * （release-assets / objects / raw.githubusercontent.com 等）。
 * 只写裸域名（`github.com`），子域自动覆盖。
 */
export const ALLOWED_UPDATE_HOSTS = ['github.com', 'githubusercontent.com', 'gitee.com'];

/** 主机是否在受信白名单内（含子域） */
export function isTrustedUpdateHost(hostname: string): boolean {
  return ALLOWED_UPDATE_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
}

/**
 * 校验更新包下载地址：HTTPS + 受信主机。
 * 与 `assertSafeRequestUrl` 是纵深关系 —— 后者管协议族（防 file:/gopher:），这里管「谁」。
 */
export function assertTrustedUpdateUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('更新包下载地址不合法');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('更新包下载地址必须使用 HTTPS（已拒绝明文 HTTP 地址）');
  }
  if (!isTrustedUpdateHost(parsed.hostname)) {
    throw new Error(
      `更新包下载地址不在受信域名内（${parsed.hostname}）：版本清单可能已被篡改，请联系发布者确认`
    );
  }
  return rawUrl;
}

/** 清单里与下载地址相关的字段（其余字段由 updater.ts 校验） */
export interface UpdateManifestLinks {
  /** 备用 / 旧客户端兼容地址：Gitee Release 附件直链 */
  url?: unknown;
  /** 主通道地址：GitHub Release 附件直链（新客户端优先） */
  githubUrl?: unknown;
}

/**
 * 按优先级解析下载候选列表：githubUrl（GitHub，主通道）→ url（Gitee，备用）。
 * - 非法、非受信或重复的地址会被跳过（记录首个拒绝原因用于全部无效时报错）；
 * - 一个可用地址都没有时抛错（行为等价于旧版对单地址的拒绝）。
 */
export function resolveDownloadUrls(manifest: UpdateManifestLinks): string[] {
  const urls: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of [manifest.githubUrl, manifest.url]) {
    if (typeof raw !== 'string') continue;
    const candidate = raw.trim();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      urls.push(assertTrustedUpdateUrl(candidate));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (urls.length === 0) {
    throw new Error(errors[0] ?? '版本清单缺少下载地址');
  }
  return urls;
}
