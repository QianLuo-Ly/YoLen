import { describe, expect, it } from 'vitest';
import { buildSignatureCheckScript } from './updaterSignature';

/** 还原 EncodedCommand 载荷（UTF-16LE base64 → 脚本文本） */
const decode = (encoded: string): string => Buffer.from(encoded, 'base64').toString('utf16le');

describe('buildSignatureCheckScript', () => {
  it('base64 解码后为 UTF-16LE 脚本，路径以单引号字面量嵌入', () => {
    const script = decode(buildSignatureCheckScript('C:\\Users\\a\\YoLen-1.8.0-setup.exe'));
    expect(script).toBe(
      "$s = Get-AuthenticodeSignature -LiteralPath 'C:\\Users\\a\\YoLen-1.8.0-setup.exe'; $s.Status"
    );
  });

  it('路径含单引号时按 PowerShell 规则翻倍转义（防脚本注入）', () => {
    const script = decode(buildSignatureCheckScript("C:\\it's\\setup.exe"));
    expect(script).toContain("'C:\\it''s\\setup.exe'");
  });

  it('输出为合法 base64，且支持空格与中文路径往返', () => {
    const encoded = buildSignatureCheckScript('D:\\my folder\\安装包.exe');
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(decode(encoded)).toContain('D:\\my folder\\安装包.exe');
  });
});
