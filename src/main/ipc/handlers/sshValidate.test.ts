import { describe, expect, it } from 'vitest';
import {
  isValidConnId,
  isValidRemotePath,
  MAX_CONN_ID_LEN,
  MAX_REMOTE_PATH_LEN
} from './sshValidate';

describe('isValidConnId', () => {
  it('接受正常连接 id（含 uuid 形态）', () => {
    expect(isValidConnId('ssh_abc123')).toBe(true);
    expect(isValidConnId('ssh_550e8400-e29b-41d4-a716-446655440000')).toBe(true);
  });

  it('拒绝非字符串 / 空串 / 超长', () => {
    expect(isValidConnId(123)).toBe(false);
    expect(isValidConnId(null)).toBe(false);
    expect(isValidConnId('')).toBe(false);
    expect(isValidConnId(' '.repeat(10))).toBe(true); // 空白串仍算字符串（长度受限即可）
    expect(isValidConnId('x'.repeat(MAX_CONN_ID_LEN + 1))).toBe(false);
  });
});

describe('isValidRemotePath', () => {
  it('接受正常路径（含根目录与空串——空串由调用方按根目录处理）', () => {
    expect(isValidRemotePath('/')).toBe(true);
    expect(isValidRemotePath('/var/log/app.log')).toBe(true);
    expect(isValidRemotePath('/a/b/c')).toBe(true);
    expect(isValidRemotePath('')).toBe(true);
  });

  it('拒绝非字符串 / 超长', () => {
    expect(isValidRemotePath(null)).toBe(false);
    expect(isValidRemotePath(undefined)).toBe(false);
    expect(isValidRemotePath(42)).toBe(false);
    expect(isValidRemotePath('x'.repeat(MAX_REMOTE_PATH_LEN + 1))).toBe(false);
  });
});
