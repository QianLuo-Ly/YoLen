/**
 * 更新安装包数字签名校验的 PowerShell 脚本构建（纯函数，独立模块以便单测）。
 *
 * 背景（2026-10-08 更新失败事故）：此前用 `-Command` + `$env:YOLEN_INSTALLER` 传路径，
 * 现场观测到间歇性「环境变量在子进程缺失」——表现为 stdout 为空、installUpdate 将其误判为
 * 「签名校验失败（未知状态）」而拒绝安装。现改为 -EncodedCommand：脚本（含路径）整体以
 * UTF-16LE base64 传入，不再经过环境变量与命令行解析两个易损通道。
 */

/** 构建签名校验脚本并编码为 -EncodedCommand 所需的 base64 */
export function buildSignatureCheckScript(exePath: string): string {
  // 单引号字面量 + 内部单引号翻倍：PowerShell 路径安全嵌入的标准写法
  // （-LiteralPath 不做通配符解析，路径含 [ ] 等字符也能精确命中文件）
  const literalPath = exePath.replace(/'/g, "''");
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${literalPath}'; $s.Status`;
  // -EncodedCommand 要求 UTF-16LE base64（PowerShell 全版本支持）
  return Buffer.from(script, 'utf16le').toString('base64');
}
