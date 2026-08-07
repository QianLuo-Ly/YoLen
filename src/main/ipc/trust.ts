import type { IpcMainInvokeEvent } from 'electron';

/**
 * 校验 IPC 调用方是否为应用自身的渲染层（dev: dev server origin；prod: file:// 打包产物）。
 * 渲染层若被 XSS / 导航到恶意页面，凭此拦截敏感通道（解密、连接、写操作等）。
 */
export function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? '';
  if (!url) return false;
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl) return url.startsWith(devUrl);
  return url.startsWith('file://');
}
