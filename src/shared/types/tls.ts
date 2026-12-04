/**
 * 职责：TLS 证书校验配置（数据库 / 消息队列 / SSH / API 客户端共用；纯数据，三端共享）。
 * 取舍：默认行为是「启用 TLS 即放行自签名」（零回归），另提供**显式**收紧通道：
 * 1. 填写自定义 CA → 视为用户指定信任锚，自动转为严格校验（对齐 curl --cacert）；
 * 2. 或显式选择「严格校验」；
 * 3. 也可显式选「放宽」以在已有 CA 时临时豁免（如调试中间证书）。
 * 判定收敛在 shared/utils.ts 的 resolveTlsMode（纯函数，可单测）；主进程侧由
 * main/ipc/security/tls.ts 的 resolveTlsOptions 统一解密并转成驱动连接选项。
 */

/** TLS 证书校验策略 */
export type TlsVerifyMode = 'verify' | 'insecure';

/** 各模块连接配置共用的 TLS 扩展字段（由 DbConnectionConfig / MqConnectionConfig 等 extends） */
export interface TlsConfigFields {
  /**
   * 证书校验策略。
   * 未设置时：verify（默认严格校验）。自签名场景须显式选择 insecure 或导入对应 CA。
   */
  tlsMode?: TlsVerifyMode;
  /** 自定义 CA 证书（PEM 文本，落盘为 enc: 密文）：自签名服务端的信任锚 */
  tlsCa?: string;
  /** 客户端证书（PEM 文本，enc: 密文）：服务端要求双向认证（mTLS）时填写 */
  tlsClientCert?: string;
  /** 客户端私钥（PEM 文本，enc: 密文）：与 tlsClientCert 配对 */
  tlsClientKey?: string;
}

/** 自定义 CA / 客户端证书的 PEM 明文长度上限（单个证书通常 <8KB，留足证书链余量） */
export const TLS_PEM_MAX_LEN = 64 * 1024;

/**
 * PEM 字段的**密文**长度上限（IPC 入参校验用）。
 * 渲染层传的是 `enc:` + base64 密文（膨胀约 4/3），取明文上限的 2 倍留足余量，
 * 避免合法证书在密文形态下被长度校验误拒。
 */
export const TLS_PEM_CIPHER_MAX_LEN = TLS_PEM_MAX_LEN * 2;
