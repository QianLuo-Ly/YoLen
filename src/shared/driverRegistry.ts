/**
 * 驱动下载源解析（纯函数，无 electron 依赖，可直接单测）。
 *
 * 背景：官方源 registry.npmjs.org 在国内网络下普遍直连超时（实测 8s 以上失败），
 * 全部驱动一排红「无法连接 npm 源」。设置页允许一键切换到国内镜像（npmmirror，
 * packument 与 tarball 格式与官方完全一致），也可用完整 https URL 指定内网自建源。
 *
 * 只接受 https：明文源可被中间人替换驱动包（安装器另有 tarball 的 sha512 校验兜底，
 * 但元数据被篡改足以让「版本号/下载地址」先失真）。
 */

/** npm 官方源 */
export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org';

/** 国内镜像（淘宝 npmmirror） */
export const MIRROR_REGISTRY = 'https://registry.npmmirror.com';

/** 源预设（设置项 drivers.registry 的合法取值） */
export type RegistryPreset = 'official' | 'mirror';

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * 设置值 / IPC 入参 → 实际源地址。永不抛错：非法值一律回落官方源。
 * - `'mirror'` → npmmirror
 * - `'official'` / 缺失 / 非法 → 官方源
 * - 完整 https URL → 原样（去尾斜杠），供企业内网自建 registry
 */
export function registryUrlOf(value: unknown): string {
  if (value === 'mirror') return MIRROR_REGISTRY;
  if (typeof value === 'string') {
    const trimmed = trimTrailingSlash(value.trim());
    if (/^https:\/\/[^\s/]+/i.test(trimmed)) return trimmed;
  }
  return OFFICIAL_REGISTRY;
}

/** 源地址 → 预设标识（界面高亮用；自建源返回 custom） */
export function registryPresetOf(url: string): RegistryPreset | 'custom' {
  const normalized = trimTrailingSlash(url.trim());
  if (normalized === OFFICIAL_REGISTRY) return 'official';
  if (normalized === MIRROR_REGISTRY) return 'mirror';
  return 'custom';
}

/** 源地址 → 展示用主机名（界面只显示域名，长 URL 不撑破行宽） */
export function registryHostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 源地址 → 中文短名（官方源 / 国内镜像 / 自建源） */
export function registryLabelOf(url: string): string {
  switch (registryPresetOf(url)) {
    case 'official':
      return '官方源';
    case 'mirror':
      return '国内镜像';
    default:
      return '自建源';
  }
}
