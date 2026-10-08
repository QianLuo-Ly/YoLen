import { describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import type { DbConnectionConfig } from '@shared/types';
import { registerSshTunnelProvider } from '../../../net/forwardRegistry';
import { applySshTunnel } from './tunnel';

function config(overrides: Partial<DbConnectionConfig> = {}): DbConnectionConfig {
  return {
    id: 'conn-1',
    name: 'mysql',
    kind: 'mysql',
    host: 'db.internal',
    port: 3306,
    user: 'root',
    password: '',
    databases: [],
    ...overrides
  };
}

describe('applySshTunnel', () => {
  // 注意：本文件首个用例必须在任何 registerSshTunnelProvider 之前执行（provider 初值为 null）
  it('SSH 提供者未注册时抛可操作错误，不静默降级', async () => {
    await expect(applySshTunnel(config({ sshConnId: 'ssh-1' }))).rejects.toThrow(
      'SSH 隧道不可用'
    );
  });

  it('未设置 sshConnId 时原样返回，不建立隧道', async () => {
    const result = await applySshTunnel(config());
    expect(result.config.host).toBe('db.internal');
    expect(result.config.port).toBe(3306);
    expect(result.sshConnId).toBe('');
    expect(result.close).toBeUndefined();
  });

  it('SQLite（文件型）即使带 sshConnId 也跳过隧道', async () => {
    const result = await applySshTunnel(
      config({ kind: 'sqlite', host: '', port: 0, filePath: 'D:/a.db', sshConnId: 'ssh-1' })
    );
    expect(result.close).toBeUndefined();
    expect(result.config.host).toBe('');
  });

  it('目标 SSH 未连接时抛明确错误', async () => {
    registerSshTunnelProvider({
      isConnected: () => false,
      openStream: async () => new PassThrough()
    });
    await expect(applySshTunnel(config({ sshConnId: 'ssh-1' }))).rejects.toThrow(
      '所选 SSH 连接未建立'
    );
  });

  it('已连接时改写 host/port 为本地转发并返回可关闭句柄', async () => {
    registerSshTunnelProvider({
      isConnected: () => true,
      openStream: async () => new PassThrough()
    });
    const result = await applySshTunnel(config({ sshConnId: 'ssh-1' }));
    expect(result.config.host).toBe('127.0.0.1');
    expect(result.config.port).toBeGreaterThan(0);
    expect(result.sshConnId).toBe('ssh-1');
    expect(typeof result.close).toBe('function');
    // 关闭幂等
    await result.close?.();
    await result.close?.();
  });
});
