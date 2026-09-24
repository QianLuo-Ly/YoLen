import { TLS_PEM_CIPHER_MAX_LEN, type TlsVerifyMode } from '@shared/types';

/**
 * TLS 扩展字段的 IPC 入参校验（纯函数，**无 electron 依赖**，可单测）。
 *
 * 为什么单独成文件而不是放进 main/ipc/tls.ts：tls.ts 需要秘密解密（secret.ts → electron.safeStorage），
 * 而 db/validate.ts、mq/validate.ts 都是被单测直接引用的纯函数模块，一旦牵进 electron 就全挂。
 * 供两处 validate 共用同一份判定（§5.6 复用优先：两边各写一份必然漂移）。
 * 约定与两个 validate 模块一致：返回错误信息字符串（合法返回 null）。
 */

/** TLS 校验策略白名单 */
const TLS_MODES = new Set<TlsVerifyMode>(['verify', 'insecure']);

/** 单个 PEM 字段校验：可缺省；存在时必须是非空字符串且不超密文上限 */
function checkPem(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return `${field}类型不合法`;
  if (value.length > TLS_PEM_CIPHER_MAX_LEN) return `${field}内容过长`;
  return null;
}

/** TLS 字段校验：tlsMode 白名单 + CA / 客户端证书 / 客户端私钥三个 PEM 字段 */
export function checkTlsFields(record: Record<string, unknown>): string | null {
  const mode = record['tlsMode'];
  if (mode !== undefined && mode !== null && !TLS_MODES.has(mode as TlsVerifyMode)) {
    return `不支持的 TLS 校验策略：${String(mode)}`;
  }
  return (
    checkPem(record['tlsCa'], 'CA 证书') ??
    checkPem(record['tlsClientCert'], '客户端证书') ??
    checkPem(record['tlsClientKey'], '客户端私钥')
  );
}
