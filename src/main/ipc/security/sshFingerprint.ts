import { createHash } from 'node:crypto';
import type { SshKnownHosts } from '@shared/types';

/**
 * 主机公钥指纹的纯函数集合（无 electron / 存储依赖，可单测）。
 *
 * 单独成文件的原因与 tlsValidate.ts 同理：sshKnownHosts.ts 需要经 store 访问磁盘，
 * 会把 electron 拖进测试环境；而指纹算法与主机标识规则恰好是最需要单测覆盖的部分
 * （一旦算法漂移，所有既有主机会被判定为「指纹不一致」而集体连不上）。
 */

/** 指纹字符串长度上限（SHA256:base64 ≈ 51 字符，留足余量以兼容其他摘要算法） */
export const MAX_FINGERPRINT_LEN = 256;

/** 主机标识长度上限（主机名 ≤253 + 端口，留足 IPv6 与世界名余量） */
const MAX_HOST_ID_LEN = 512;

/**
 * 主机标识：host:port。
 * IPv6 字面量加方括号（`[::1]:22`），避免与端口分隔符歧义——与 URL / ssh 命令行的书写一致，
 * 用户看到记录时能直接对上。
 */
export function hostKeyId(host: string, port: number): string {
  const normalized = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${normalized}:${port}`;
}

/** 公钥 → OpenSSH 风格 SHA256 指纹（base64 去尾部 padding，与 ssh-keygen -lf 输出一致） */
export function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/**
 * known_hosts 记录形状清洗：仅接受「非空字符串键 → 指纹字符串」的扁平映射，逐条过滤非法项。
 * 存储文件可能被外部编辑或损坏，非法条目直接丢弃而非整表作废（单条坏了不该让全部主机失忆）。
 */
export function sanitizeKnownHosts(raw: unknown): SshKnownHosts {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: SshKnownHosts = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!id || id.length > MAX_HOST_ID_LEN) continue;
    if (typeof value !== 'string' || !value || value.length > MAX_FINGERPRINT_LEN) continue;
    out[id] = value;
  }
  return out;
}
