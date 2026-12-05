/**
 * 职责：按 HTTP 响应声明的字符集解码响应体字节。
 * 约束：仅用于文本展示；二进制响应仍按 UTF-8 解码，不改变既有行为。
 * 限制：不猜测「声明与实际不符」的脏数据，响应头写 gbk 就按 gbk 解。
 */

/**
 * 从 Content-Type 提取 charset 参数（忽略大小写、允许引号包裹、容忍多余分号）
 * @param contentType 原始响应头，可为 null
 * @returns 编码标签；未声明时返回 null
 */
export function charsetFromContentType(contentType: string | null | undefined): string | null {
  const match = /;\s*charset\s*=\s*"?([^;"\s]+)"?/i.exec(contentType ?? '');
  return match?.[1]?.trim() ?? null;
}

/**
 * 按响应声明的字符集解码；声明缺失、为 UTF-8 别名或标签不受支持时回退 UTF-8。
 * 回退而不是抛错：老服务常把 charset 写成私有名或拼错，不能因此丢掉整个响应体。
 * @param bytes 响应体原始字节（已按上限截断）
 * @param contentType 响应的 Content-Type 头，可为 null
 * @returns 解码后的文本
 */
export function decodeResponseText(bytes: Uint8Array, contentType: string | null): string {
  const label = charsetFromContentType(contentType);
  if (label && !/^utf-?8$/i.test(label)) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // 未知编码标签 → 交由下方 UTF-8 回退
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}
