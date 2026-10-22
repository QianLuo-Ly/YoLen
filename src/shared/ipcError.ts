/**
 * IPC 错误码契约（三端共用：主进程抛出 / preload 解码 / 渲染层消费）。
 *
 * 背景与约定（AGENTS.md §5.7）：
 * - 「预期业务失败」继续走 `{ ok: false, error }` 结果对象（渲染层按 ok 分支，已有 128 处消费点）。
 * - 「需要程序化区分失败类型」的异常走 throw：主进程 `throw new IpcError(code, message)`，
 *   经 trust.ts 的全局 handle 包装自动编码为信封文本跨桥，preload 解码后渲染层拿到
 *   带 `.code` 的 Error（`getIpcErrorCode(e)` 读取）。
 * - 未打码的普通 Error 原样透传（仅文案，无 code）——渲染层拿不到 code 时按通用失败处理。
 *   因此**只给真正需要分型的错误打码**，不为「以后可能有用」贴标签。
 */

/** IPC 错误码。新增值时同步更新 IPC_ERROR_CODES 运行时集合（decode 侧校验用） */
export type IpcErrorCode =
  /** 用户主动取消（渲染层可静默处理，不弹错误） */
  | 'cancelled'
  /** 操作超时（连接/请求兜底超时） */
  | 'timeout'
  /** 参数校验失败 */
  | 'validation'
  /** 目标连接未建立（需先建连） */
  | 'not-connected'
  /** 互斥冲突：同类操作已在进行中（如并发导入） */
  | 'busy'
  /** 资源不存在 */
  | 'not-found'
  /** IPC 调用来源不可信（守卫拦截，正常 UI 不会遇到） */
  | 'untrusted'
  /** 磁盘/持久化失败 */
  | 'storage'
  /** 未分类的内部错误（兜底） */
  | 'internal';

/** 运行时码集合：decode 侧校验信封内容，防止 JSON 注入伪造任意 code */
const IPC_ERROR_CODES: ReadonlySet<string> = new Set<IpcErrorCode>([
  'cancelled',
  'timeout',
  'validation',
  'not-connected',
  'busy',
  'not-found',
  'untrusted',
  'storage',
  'internal'
]);

/** 带 code 的 IPC 错误：主进程 handler 用它抛出，渲染层按 `getIpcErrorCode(e)` 消费 */
export class IpcError extends Error {
  readonly code: IpcErrorCode;

  constructor(code: IpcErrorCode, message: string) {
    super(message);
    this.name = 'IpcError';
    this.code = code;
  }
}

/**
 * 信封标记前缀：跨 Electron invoke 桥的唯一可行通道是 Error.message（自定义字段不序列化）。
 * 标记足够独特，业务文案不可能以它开头。
 */
const ENVELOPE_MARKER = '__yolen-ipc-error__:';

/** 主进程侧：把 code + message 编码为可跨桥的信封文本（作为 Error.message 抛出） */
export function encodeIpcError(code: IpcErrorCode, message: string): string {
  return ENVELOPE_MARKER + JSON.stringify([code, message]);
}

/** preload 侧：尝试把 Error.message 解码为 { code, message }；非信封文本返回 null（原样透传） */
export function decodeIpcErrorMessage(raw: string): { code: IpcErrorCode; message: string } | null {
  if (!raw.startsWith(ENVELOPE_MARKER)) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(ENVELOPE_MARKER.length));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [code, message] = parsed;
    if (typeof code !== 'string' || !IPC_ERROR_CODES.has(code)) return null;
    if (typeof message !== 'string') return null;
    return { code: code as IpcErrorCode, message };
  } catch {
    return null;
  }
}

/**
 * 渲染层消费入口：读取 IPC 错误码。
 * 非信封错误（普通 throw）返回 undefined —— 调用方按通用失败处理，只展示文案。
 */
export function getIpcErrorCode(error: unknown): IpcErrorCode | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && IPC_ERROR_CODES.has(code) ? (code as IpcErrorCode) : undefined;
}
