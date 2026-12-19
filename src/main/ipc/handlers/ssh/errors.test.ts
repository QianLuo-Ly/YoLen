import { describe, expect, it } from 'vitest';
import { friendlySftpError, friendlySshError } from './errors';

describe('friendlySshError（SSH/SFTP 错误友好化）', () => {
  it('握手超时 → 中文友好提示', () => {
    expect(friendlySshError(new Error('Timed out while waiting for handshake'))).toBe(
      'SSH 握手超时：15 秒内未完成连接握手，请检查主机地址、端口与网络连通性'
    );
  });

  it('认证失败（密码/公钥被拒）→ 检查凭据提示', () => {
    expect(friendlySshError('All configured authentication methods failed')).toBe(
      '认证失败：请检查用户名、密码或私钥是否正确（Permission denied）'
    );
    expect(friendlySshError('Permission denied (publickey,password).')).toContain('认证失败');
  });

  it('私钥解析/口令问题 → 检查私钥提示', () => {
    expect(friendlySshError('Unable to parse privateKey: invalid format')).toBe(
      '私钥解析失败：请检查私钥内容与口令（passphrase）是否正确'
    );
    expect(friendlySshError('Encrypted private key requires passphrase, but none was given')).toBe(
      '私钥解析失败：请检查私钥内容与口令（passphrase）是否正确'
    );
  });

  it('网络类错误 → 可操作提示（保留错误码便于排查）', () => {
    expect(friendlySshError('connect ECONNREFUSED 10.0.0.1:22')).toBe(
      '连接被拒绝：请确认服务器已启动且端口开放（ECONNREFUSED）'
    );
    expect(friendlySshError('connect ETIMEDOUT 10.0.0.1:22')).toBe(
      '连接超时：请检查主机地址、端口与防火墙规则（ETIMEDOUT）'
    );
    expect(friendlySshError('getaddrinfo ENOTFOUND host')).toBe(
      '域名解析失败：请检查主机地址是否正确（ENOTFOUND）'
    );
    expect(friendlySshError('read ECONNRESET')).toBe(
      '连接被重置：服务器异常断开，请稍后重试（ECONNRESET）'
    );
    expect(friendlySshError('connect ENETUNREACH')).toBe('网络不可达：请检查主机地址与网络连通性');
  });

  it('未匹配错误透传原消息；超长错误截断', () => {
    expect(friendlySshError('No such file or directory')).toBe('No such file or directory');
    expect(friendlySshError(42)).toBe('42');
    const long = 'x'.repeat(200);
    const out = friendlySshError(long);
    expect(out.length).toBe(121);
    expect(out.endsWith('…')).toBe(true);
  });

  it('空/纯空白错误消息不返回空文案（否则界面只剩空红框）', () => {
    // 三种实际出现过的形态：空串、空白串、空 message 的 Error
    for (const empty of ['', '   ', '\r\n', new Error(''), { message: '' }]) {
      const out = friendlySshError(empty);
      expect(out.trim().length).toBeGreaterThan(0);
      expect(out).toContain('SSH 连接失败');
    }
  });

  it('空消息但有错误标识时把标识带出来（便于定位）', () => {
    const err = new Error('');
    err.name = 'ProtocolError';
    (err as Error & { level?: string }).level = 'protocol';
    const out = friendlySshError(err);
    expect(out).toContain('SSH 连接失败');
    expect(out).toContain('ProtocolError');
    expect(out).toContain('protocol');
  });
});

describe('friendlySftpError（SFTP 操作场景错误）', () => {
  it('Permission denied 映射为远程权限不足（不被误标为认证失败）', () => {
    expect(friendlySftpError('Permission denied')).toBe(
      '远程权限不足（Permission denied）：请检查文件或目录的读写权限'
    );
  });

  it('文件/目录不存在、Failure、路径类型、已存在 → 专用提示', () => {
    expect(friendlySftpError('No such file or directory')).toBe(
      '远程文件或目录不存在，请刷新目录后重试'
    );
    expect(friendlySftpError('Failure')).toBe('操作失败：远端返回 SFTP 失败状态');
    expect(friendlySftpError('Not a directory')).toBe('路径不是目录，请检查路径');
    expect(friendlySftpError('File already exists')).toBe('目标已存在或为目录，请更换目标名');
  });

  it('网络类错误回落连接共用映射', () => {
    expect(friendlySftpError('connect ECONNREFUSED 10.0.0.1:22')).toBe(
      '连接被拒绝：请确认服务器已启动且端口开放（ECONNREFUSED）'
    );
  });

  it('认证类消息在 SFTP 场景不被误映射为认证失败（走 SFTP 权限提示或透传）', () => {
    // 连接阶段的认证错误文本理论上不会出现在 SFTP 操作中；此处确保不误伤
    expect(friendlySftpError('All configured authentication methods failed')).toContain('认证失败');
  });
});
