/**
 * TLS 连接选项的形状与摘要计算（纯函数，**无 electron 依赖**，可单测）。
 *
 * 为什么单独成文件而不是留在 main/ipc/tls.ts：tls.ts 需要解密 PEM（secret.ts → electron.safeStorage），
 * 一被拖进测试环境就全挂；而「摘要算法」恰恰是最需要单测锁死的部分——它参与连接池的
 * 幂等比较（配置没变则复用连接），一旦算法漂移会出现两种恶劣后果：
 * 要么每次都判定「配置变了」而反复重连，要么证书换了却判定「没变」而继续用旧连接。
 */

/** 解析结果：Node tls.connect 的通用子集（各驱动 SDK 基本都能直接吃这几个字段） */
export interface ResolvedTlsOptions {
  /** false = 放行自签名/跳过证书链校验（历史默认行为）；true = 严格校验 */
  rejectUnauthorized: boolean;
  /** 自定义 CA 证书链（PEM） */
  ca?: string;
  /** 客户端证书（PEM，mTLS） */
  cert?: string;
  /** 客户端私钥（PEM，mTLS） */
  key?: string;
}

/**
 * 是否为「放宽校验」模式。
 * 用于在 UI / 日志侧提示风险（不影响连接行为），也便于调用方做差异化处理。
 */
export function isInsecureTls(options: ResolvedTlsOptions | undefined): boolean {
  return options !== undefined && !options.rejectUnauthorized;
}

/**
 * TLS 选项摘要（连接池「配置是否变化 → 是否需要重建连接」的比较依据）。
 * 只记校验策略与各证书的长度，不落明文证书内容（避免把 CA/私钥带进连接快照与日志）。
 */
export function tlsOptionsFingerprint(options: ResolvedTlsOptions | undefined): string {
  if (!options) return '';
  return [
    options.rejectUnauthorized ? 'verify' : 'insecure',
    options.ca?.length ?? 0,
    options.cert?.length ?? 0,
    options.key?.length ?? 0
  ].join(':');
}
