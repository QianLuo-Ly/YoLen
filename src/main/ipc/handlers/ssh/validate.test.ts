import { describe, expect, it } from 'vitest';
import type { SshConnectionConfig } from '@shared/types';
import {
  MAX_CONN_ID_LEN,
  MAX_FIELD_LEN,
  MAX_PRIVATE_KEY_LEN,
  MAX_REMOTE_PATH_LEN,
  MAX_SECRET_LEN,
  isValidConnId,
  isValidEndpoint,
  isValidRemotePath,
  isValidSshConfig,
  type SshEndpoint
} from './validate';

/** 非法形态测试构造器：刻意绕过静态类型，模拟「被攻陷渲染层灌入非预期类型」的真实场景 */
function endpoint(overrides: Record<string, unknown> = {}): SshEndpoint {
  return {
    host: 'db.internal',
    port: 22,
    user: 'deploy',
    authType: 'password',
    password: 'enc:xxx',
    privateKey: '',
    ...overrides
  } as unknown as SshEndpoint;
}

function config(overrides: Record<string, unknown> = {}): SshConnectionConfig {
  return {
    id: 'ssh_1',
    name: '生产机',
    host: 'db.internal',
    port: 22,
    user: 'deploy',
    authType: 'password',
    password: 'enc:xxx',
    privateKey: '',
    hostKeyPolicy: 'accept-new',
    ...overrides
  } as unknown as SshConnectionConfig;
}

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

describe('isValidEndpoint（目标主机与跳板机共用同一套约束）', () => {
  it('合法端点通过（password / privateKey 两种认证）', () => {
    expect(isValidEndpoint(endpoint())).toBe(true);
    expect(isValidEndpoint(endpoint({ authType: 'privateKey' }))).toBe(true);
  });

  it('非对象 / null / 数组拒绝', () => {
    expect(isValidEndpoint(undefined)).toBe(false);
    expect(isValidEndpoint(null)).toBe(false);
    expect(isValidEndpoint([] as unknown as SshEndpoint)).toBe(false);
  });

  it('端口必须是 1-65535 的整数（小数 / 越界 / 非数字均拒绝）', () => {
    expect(isValidEndpoint(endpoint({ port: 1 }))).toBe(true);
    expect(isValidEndpoint(endpoint({ port: 65535 }))).toBe(true);
    expect(isValidEndpoint(endpoint({ port: 0 }))).toBe(false);
    expect(isValidEndpoint(endpoint({ port: 65536 }))).toBe(false);
    expect(isValidEndpoint(endpoint({ port: 22.5 }))).toBe(false);
    expect(isValidEndpoint(endpoint({ port: '22' }))).toBe(false);
    expect(isValidEndpoint(endpoint({ port: NaN }))).toBe(false);
  });

  it('认证方式白名单（仅 password / privateKey）', () => {
    expect(isValidEndpoint(endpoint({ authType: 'agent' }))).toBe(false);
    expect(isValidEndpoint(endpoint({ authType: '' }))).toBe(false);
    expect(isValidEndpoint(endpoint({ authType: 'PASSWORD' }))).toBe(false);
  });

  it('字符串字段长度上限：host/user 512，私钥口令 1.4MB(密文)，私钥内容 64KB', () => {
    expect(isValidEndpoint(endpoint({ host: 'h'.repeat(MAX_FIELD_LEN) }))).toBe(true);
    expect(isValidEndpoint(endpoint({ host: 'h'.repeat(MAX_FIELD_LEN + 1) }))).toBe(false);
    expect(isValidEndpoint(endpoint({ user: 'u'.repeat(MAX_FIELD_LEN + 1) }))).toBe(false);
    expect(isValidEndpoint(endpoint({ password: 'p'.repeat(MAX_SECRET_LEN) }))).toBe(true);
    expect(isValidEndpoint(endpoint({ password: 'p'.repeat(MAX_SECRET_LEN + 1) }))).toBe(false);
    expect(isValidEndpoint(endpoint({ privateKey: 'k'.repeat(MAX_PRIVATE_KEY_LEN) }))).toBe(true);
    expect(isValidEndpoint(endpoint({ privateKey: 'k'.repeat(MAX_PRIVATE_KEY_LEN + 1) }))).toBe(
      false
    );
  });

  it('非字符串字段直接拒绝（不被 undefined / 数字蒙混过关）', () => {
    expect(isValidEndpoint(endpoint({ host: 42 }))).toBe(false);
    expect(isValidEndpoint(endpoint({ password: undefined }))).toBe(false);
    expect(isValidEndpoint(endpoint({ host: undefined }))).toBe(false);
    expect(isValidEndpoint(endpoint({ user: null }))).toBe(false);
    expect(isValidEndpoint(endpoint({ privateKey: ['enc:k'] }))).toBe(false);
  });
});

describe('isValidSshConfig（连接配置结构 + hostKeyPolicy 白名单 + 跳板机）', () => {
  it('最小合法配置通过（hostKeyPolicy / jump 均可缺省，兼容旧配置）', () => {
    expect(isValidSshConfig(config())).toBe(true);
    expect(isValidSshConfig(config({ hostKeyPolicy: undefined }))).toBe(true);
    expect(isValidSshConfig(config({ hostKeyPolicy: 'off' }))).toBe(true);
    expect(isValidSshConfig(config({ hostKeyPolicy: 'accept-new' }))).toBe(true);
  });

  it('旧配置（无 hostKeyPolicy 字段）仍合法：零回归', () => {
    const legacy = config();
    delete legacy.hostKeyPolicy;
    expect(isValidSshConfig(legacy)).toBe(true);
  });

  it('hostKeyPolicy 白名单：未知值拒绝', () => {
    expect(isValidSshConfig(config({ hostKeyPolicy: 'strict' }))).toBe(false);
    expect(isValidSshConfig(config({ hostKeyPolicy: '' }))).toBe(false);
    expect(isValidSshConfig(config({ hostKeyPolicy: true }))).toBe(false);
  });

  it('id / name 类型与长度校验', () => {
    expect(isValidSshConfig(config({ id: 42 }))).toBe(false);
    expect(isValidSshConfig(config({ name: 'n'.repeat(MAX_FIELD_LEN + 1) }))).toBe(false);
    expect(isValidSshConfig(config({ name: '' }))).toBe(true); // 空名合法，非空由上层 UI 保证
  });

  it('非法目标端点拒绝（端口越界 / 认证方式不合法）', () => {
    expect(isValidSshConfig(config({ port: 0 }))).toBe(false);
    expect(isValidSshConfig(config({ authType: 'agent' }))).toBe(false);
  });

  it('跳板机走同一套端点约束：合法跳板机通过，非法跳板机拒绝', () => {
    const jump = {
      host: 'bastion.internal',
      port: 22,
      user: 'jump',
      authType: 'privateKey',
      password: '',
      privateKey: 'enc:key'
    };
    expect(isValidSshConfig(config({ jump }))).toBe(true);
    expect(isValidSshConfig(config({ jump: { ...jump, port: 0 } }))).toBe(false);
    expect(isValidSshConfig(config({ jump: { ...jump, host: undefined } }))).toBe(false);
    expect(isValidSshConfig(config({ jump: { ...jump, authType: 'agent' } }))).toBe(false);
    expect(isValidSshConfig(config({ jump: { ...jump, privateKey: 'k'.repeat(70_000) } }))).toBe(
      false
    );
  });

  it('jump 为数组 / 非对象拒绝；null / undefined 视为未配置', () => {
    expect(isValidSshConfig(config({ jump: [] }))).toBe(false);
    expect(isValidSshConfig(config({ jump: 'bastion' }))).toBe(false);
    expect(isValidSshConfig(config({ jump: undefined }))).toBe(true);
    expect(isValidSshConfig(config({ jump: null }))).toBe(true);
  });

  it('非对象配置直接拒绝', () => {
    expect(isValidSshConfig(null as unknown as SshConnectionConfig)).toBe(false);
    expect(isValidSshConfig([] as unknown as SshConnectionConfig)).toBe(false);
  });
});
