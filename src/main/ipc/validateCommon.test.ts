import { describe, expect, it } from 'vitest';
import {
  checkId,
  checkName,
  checkOptionalNumber,
  checkPort,
  isPlainObject,
  optionalString
} from './validateCommon';

describe('checkName / checkId', () => {
  it('合法值通过；类型 / 空串 / 超长拒绝', () => {
    expect(checkName('本地库', '连接名')).toBeNull();
    expect(checkName(42, '连接名')).toBe('连接名类型不合法');
    expect(checkName('   ', '连接名')).toBe('连接名不能为空');
    expect(checkName('x'.repeat(254), '连接名')).toContain('超长');
  });

  it('checkId 用统一的 253 上限与固定字段名', () => {
    expect(checkId('db_1')).toBeNull();
    expect(checkId('')).toContain('连接 id');
    expect(checkId('x'.repeat(254))).toContain('连接 id');
  });
});

describe('checkPort', () => {
  it('1-65535 通过；非数字 / 越界拒绝', () => {
    expect(checkPort(1)).toBeNull();
    expect(checkPort(65535)).toBeNull();
    expect(checkPort('3306')).toBe('端口不合法');
    expect(checkPort(0)).toContain('超出范围');
    expect(checkPort(65536)).toContain('超出范围');
  });

  it('allowZero：文件型数据库（SQLite）放行 port=0', () => {
    expect(checkPort(0, true)).toBeNull();
  });
});

describe('optionalString', () => {
  it('undefined / null / 空串均合法', () => {
    expect(optionalString(undefined, '路径', 512)).toBeNull();
    expect(optionalString(null, '路径', 512)).toBeNull();
    expect(optionalString('', '路径', 512)).toBeNull();
  });

  it('超上限与类型错误拒绝（上限由调用方按字段语义给）', () => {
    expect(optionalString('x'.repeat(513), '路径', 512)).toContain('超长');
    expect(optionalString(7, '路径', 512)).toBe('路径类型不合法');
  });
});

describe('checkOptionalNumber', () => {
  it('缺省合法；范围外的数值拒绝', () => {
    expect(checkOptionalNumber(undefined, '管理端口', 1, 65535)).toBeNull();
    expect(checkOptionalNumber(8161, '管理端口', 1, 65535)).toBeNull();
    expect(checkOptionalNumber(0, '管理端口', 1, 65535)).toContain('超出范围');
    expect(checkOptionalNumber(Number.NaN, '管理端口', 1, 65535)).toBe('管理端口不合法');
  });
});

describe('isPlainObject', () => {
  it('只认普通对象（数组 / null / 标量都不算）', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject('x')).toBe(false);
  });
});
