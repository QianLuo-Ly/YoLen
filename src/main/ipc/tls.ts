import { resolveTlsMode } from '@shared/utils';
import { TLS_PEM_CIPHER_MAX_LEN, TLS_PEM_MAX_LEN, type TlsConfigFields } from '@shared/types';
import { resolveSecret } from './secret';
import type { ResolvedTlsOptions } from './tlsOptions';

/**
 * TLS 连接配置统一解析（数据库 / 消息队列 / 后续 API 客户端 mTLS 共用）。
 *
 * 为什么收敛到一处：TLS 校验与证书链的处理此前散落在各驱动里，且**行为不一致**——
 * 全部是硬编码的「放行自签名」，既没有校验开关也没有 CA 导入通道（企业审计必挂）。
 * 各驱动只负责把本函数返回的选项塞进自己 SDK 对应字段，判定/解密逻辑保持单一来源。
 *
 * 纯函数部分（ResolvedTlsOptions / isInsecureTls / tlsOptionsFingerprint）拆到 ./tlsOptions，
 * 此处只保留必须触碰 electron 的解密与组装。对外仍从本模块统一导出，调用方无需关心拆分。
 */
export type { ResolvedTlsOptions } from './tlsOptions';
export { isInsecureTls, tlsOptionsFingerprint } from './tlsOptions';

/**
 * TLS 配置字段 → 驱动连接选项。
 * - `ssl` 为假 → undefined：调用方不应做任何 TLS 相关配置（与历史行为逐字节一致）
 * - 校验策略见 @shared/utils 的 resolveTlsMode（无配置 = 放宽，零回归；有 CA 或显式选择 = 严格）
 * - PEM 字段在主进程内解密（渲染层只传 enc: 密文，防 XSS 窃取私钥）
 */
export function resolveTlsOptions(
  fields: TlsConfigFields | undefined,
  ssl: boolean | undefined
): ResolvedTlsOptions | undefined {
  if (!ssl) return undefined;
  const ca = readPem(fields?.tlsCa, 'CA');
  const cert = readPem(fields?.tlsClientCert, '客户端证书');
  const key = readPem(fields?.tlsClientKey, '客户端私钥');
  return {
    rejectUnauthorized: resolveTlsMode(fields?.tlsMode, ca !== undefined) === 'verify',
    ...(ca ? { ca } : {}),
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {})
  };
}

/**
 * 读取并解密 PEM 字段：空/缺失 → undefined。
 * 两段式长度校验：先按密文上限拦截超长入参（防异常数据整体解密进内存），
 * 解密后再按明文上限复检（密文可解出更长的明文，不能只信入参长度）。
 */
function readPem(value: string | undefined, label: string): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (value.length > TLS_PEM_CIPHER_MAX_LEN) {
    throw new Error(`${label}内容过长，请确认粘贴的是证书文本`);
  }
  let plain: string;
  try {
    plain = resolveSecret(value);
  } catch {
    // 不把 resolveSecret 的内部文案（「连接密码」）透出去：这里的上下文是证书
    throw new Error(`${label}解密失败（系统密钥已变更？），请在连接配置中重新粘贴`);
  }
  if (plain.length > TLS_PEM_MAX_LEN) {
    throw new Error(`${label}内容过长（上限 ${TLS_PEM_MAX_LEN / 1024}KB），请确认粘贴的是证书文本`);
  }
  return plain;
}
