import type { IpcMainInvokeEvent } from 'electron';
import { ipcMain } from 'electron';
import { dirname, join, normalize, sep } from 'path';
import { fileURLToPath } from 'url';

/** 已安装全局守卫标记（防重复包装） */
let guardInstalled = false;

/**
 * 校验 URL 是否为应用自身的可信来源（dev: dev server origin；prod: file:// 打包产物目录）。
 *
 * 注意：不能使用 `startsWith` 前缀匹配——`http://localhost:5199.evil.com` 会被
 * `url.startsWith('http://localhost:5199')` 误判为可信。这里严格比较 protocol/hostname/port，
 * 生产环境再校验 file:// 路径位于渲染产物目录内。
 */
export function isTrustedUrl(url: string): boolean {
  if (!url) return false;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl) {
    let dev: URL;
    try {
      dev = new URL(devUrl);
    } catch {
      return false;
    }
    return (
      parsed.protocol === dev.protocol &&
      parsed.hostname === dev.hostname &&
      parsed.port === dev.port &&
      // 同 origin 下的子路径（HMR 客户端、hash 路由等）放行
      parsed.pathname.startsWith(dev.pathname)
    );
  }

  // 生产环境：仅允许渲染产物目录内的 file:// 页面
  if (parsed.protocol !== 'file:') return false;
  let filePath: string;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return false;
  }
  // 与 window.ts 的 loadFile(join(__dirname, '../renderer/index.html')) 保持一致
  const rendererDir = dirname(join(__dirname, '../renderer/index.html'));
  const normalized = normalize(filePath).toLowerCase();
  const root = normalize(rendererDir).toLowerCase();
  return normalized === root || normalized.startsWith(root + sep);
}

/**
 * 校验 IPC 调用方是否为应用自身的渲染层（dev: dev server origin；prod: file:// 打包产物）。
 * 渲染层若被 XSS / 导航到恶意页面，凭此拦截敏感通道（解密、连接、写操作等）。
 */
export function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  return isTrustedUrl(event.senderFrame?.url ?? '');
}

/**
 * 校验请求目标 URL 的协议白名单（SSRF 纵深防御）：
 * - fetch/SSE 允许 http/https
 * - WebSocket 允许 ws/wss
 * 渲染层拼错协议（file://、gopher:// 等）或恶意构造时直接拒绝，不发起请求。
 */
export function assertSafeRequestUrl(rawUrl: string, kind: 'http' | 'ws'): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('请求 URL 不合法');
  }
  const allowed = kind === 'ws' ? ['ws:', 'wss:'] : ['http:', 'https:'];
  if (!allowed.includes(parsed.protocol)) {
    throw new Error(`不支持的协议：${parsed.protocol}（仅允许 ${allowed.join(' / ')}）`);
  }
  return rawUrl;
}

/**
 * 给 ipcMain.handle 统一安装「可信来源」守卫：
 * 所有 IPC 通道（含未来新增）一律要求调用方是应用自身渲染层，
 * 避免 XSS / 恶意导航后利用已建立连接执行任意 SQL / 删文件 / 删 Pod 等。
 * 各 handler 内手写的 isTrustedSender 校验保留，作为双保险（语义一致）。
 */
export function installIpcTrustGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const rawHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, listener: (...args: unknown[]) => unknown) => {
    rawHandle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!isTrustedSender(event)) {
        throw new Error('IPC 调用来源不可信');
      }
      return (listener as (...a: unknown[]) => unknown)(event, ...args);
    });
  }) as typeof ipcMain.handle;
  // handleOnce 同样包装：守卫只盖 handle 会留一个「一次性通道」绕过面。
  // 新增 ipcMain 注册 API（如未来的 on/handleListener）必须同步在此包装
  const rawHandleOnce = ipcMain.handleOnce.bind(ipcMain);
  ipcMain.handleOnce = ((channel: string, listener: (...args: unknown[]) => unknown) => {
    rawHandleOnce(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!isTrustedSender(event)) {
        throw new Error('IPC 调用来源不可信');
      }
      return (listener as (...a: unknown[]) => unknown)(event, ...args);
    });
  }) as typeof ipcMain.handleOnce;
}
