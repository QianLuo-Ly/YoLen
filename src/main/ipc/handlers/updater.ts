import { app, net, shell } from 'electron';
import semver from 'semver';
import { assertSafeRequestUrl } from '../trust';
import type { UpdateCheckResult } from '@shared/types';

/**
 * 更新清单地址：Gitee 公开仓库根目录 version.json 的 raw 直链。
 * 仓库：https://gitee.com/YoLen_Ly/yolen（公开，默认分支 master）
 * version.json 格式：{ "version": "1.4.1", "notes": "更新说明", "url": "下载直链" }
 * 每次发版：改 package.json 版本 → build:win → 更新 CHANGELOG.md →
 * 上传安装包到 Gitee Release（tag 与版本一致）→ 更新本清单。
 * 注意：仓库须保持公开（private 仓库 raw 下载需认证）。
 */
const UPDATE_MANIFEST_URL = 'https://gitee.com/YoLen_Ly/yolen/raw/master/version.json';
/** 默认发布页：从清单地址推导 Gitee releases 页（version.json 未提供 url 时兜底） */
const DEFAULT_RELEASE_PAGE = UPDATE_MANIFEST_URL.replace(
  /\/raw\/[^/]+\/version\.json$/,
  '/releases'
);
/** 检查超时：10 秒（启动静默检查不阻塞、失败自动降级） */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * 检查更新：拉取 version.json → semver 比对。
 * 任何失败（网络不可达 / 超时 / 格式错误）都返回 ok=false 而非抛异常，
 * 渲染层据此静默降级（启动自动检查不打扰用户，关于页显示失败可重试）。
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  try {
    const response = await net.fetch(UPDATE_MANIFEST_URL, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    if (!response.ok) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion: '',
        error: `版本服务器响应异常（HTTP ${response.status}）`
      };
    }
    const manifest = (await response.json()) as {
      version?: unknown;
      notes?: unknown;
      url?: unknown;
    };
    const latestVersion = typeof manifest.version === 'string' ? manifest.version.trim() : '';
    if (!latestVersion || !semver.valid(latestVersion)) {
      return {
        ok: false,
        hasUpdate: false,
        currentVersion,
        latestVersion,
        error: '版本清单格式不正确（缺少合法的 version 字段）'
      };
    }
    return {
      ok: true,
      hasUpdate: semver.gt(latestVersion, currentVersion),
      currentVersion,
      latestVersion,
      notes: typeof manifest.notes === 'string' ? manifest.notes : undefined,
      url: typeof manifest.url === 'string' && manifest.url ? manifest.url : DEFAULT_RELEASE_PAGE
    };
  } catch (error) {
    return {
      ok: false,
      hasUpdate: false,
      currentVersion,
      latestVersion: '',
      error: error instanceof Error ? error.message : String(error)
    };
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
