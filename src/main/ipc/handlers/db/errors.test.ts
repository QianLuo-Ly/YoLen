import { describe, expect, it } from 'vitest';
import { friendlyDbError, isEsAlreadyExists, isNamespaceExists } from './errors';

describe('friendlyDbError 脱敏', () => {
  it('剥离 URL 式凭据（mongodb://user:pass@ → //***@）', () => {
    expect(friendlyDbError(new Error('mongodb://user:pass@host:27017 连接失败'), 'mongodb')).toBe(
      'mongodb://***@host:27017 连接失败'
    );
  });
  it('普通错误原样返回（不误伤）', () => {
    expect(friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:3306'), 'mysql')).toBe(
      'connect ECONNREFUSED 127.0.0.1:3306'
    );
  });
  it('非 Error 值（字符串）也能处理', () => {
    expect(friendlyDbError('simple string error', 'mysql')).toBe('simple string error');
  });
});

describe('friendlyDbError 类型特化提示', () => {
  it('Oracle ORA-12505 → Service Name 无法解析提示', () => {
    const msg = friendlyDbError(
      new Error('ORA-12505: TNS:listener does not currently know of SID'),
      'oracle'
    );
    expect(msg).toContain('Service Name 无法解析');
    expect(msg).toContain('XE / ORCLPDB1');
  });
  it('认证失败（mysql）→ 通用认证提示', () => {
    expect(
      friendlyDbError(
        new Error('ER_ACCESS_DENIED_ERROR: Access denied authentication failed'),
        'mysql'
      )
    ).toBe('认证失败：请检查用户名/密码是否正确（mysql）');
  });
  it('认证失败（mongodb）→ MongoDB 特化提示', () => {
    expect(friendlyDbError(new Error('Authentication failed'), 'mongodb')).toBe(
      '认证失败：本地 MongoDB 默认无认证，请清空用户名和密码后重试；若服务器开启了认证，请确认用户名/密码正确'
    );
  });
  it('ClickHouse 连接被拒 → HTTP 端口提示', () => {
    const msg = friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:9000'), 'clickhouse');
    expect(msg).toContain('HTTP 端口，默认 8123');
  });
  it('Doris 连接被拒 → FE 查询端口提示', () => {
    const msg = friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:8030'), 'doris');
    expect(msg).toContain('FE 查询端口，默认 9030');
  });
  it('InfluxDB 401 → Token 特化提示（优先于通用认证分支）', () => {
    const err = Object.assign(new Error('unauthorized access'), { statusCode: 401 });
    expect(friendlyDbError(err, 'influxdb')).toContain('API Token 无效或未提供');
  });
  it('InfluxDB 404 → org / 版本特化提示', () => {
    const err = Object.assign(new Error('organization not found'), { statusCode: 404 });
    expect(friendlyDbError(err, 'influxdb')).toContain('org（组织名）');
  });
  it('InfluxDB 403 → Token 权限提示', () => {
    const err = Object.assign(new Error('insufficient permissions'), { statusCode: 403 });
    expect(friendlyDbError(err, 'influxdb')).toContain('权限不足');
  });
  it('InfluxDB 连接被拒 → HTTP 端口提示', () => {
    const msg = friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:8086'), 'influxdb');
    expect(msg).toContain('HTTP API 端口，默认 8086');
  });
  it('端口提示不误伤其他类型（mysql 的 ECONNREFUSED 原样返回）', () => {
    expect(friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:3306'), 'mysql')).toBe(
      'connect ECONNREFUSED 127.0.0.1:3306'
    );
  });
});

describe('已存在判定', () => {
  it('isNamespaceExists：错误码 48 / codeName 命中', () => {
    expect(isNamespaceExists({ code: 48 })).toBe(true);
    expect(isNamespaceExists({ codeName: 'NamespaceExists' })).toBe(true);
    expect(isNamespaceExists({ code: 47 })).toBe(false);
    expect(isNamespaceExists(null)).toBe(false);
  });
  it('isEsAlreadyExists：resource_already_exists_exception 命中', () => {
    expect(
      isEsAlreadyExists({
        meta: { body: { error: { type: 'resource_already_exists_exception' } } }
      })
    ).toBe(true);
    expect(isEsAlreadyExists({ meta: { body: { error: { type: 'other' } } } })).toBe(false);
    expect(isEsAlreadyExists(new Error('boom'))).toBe(false);
  });
});

describe('friendlyDbError TiDB / OceanBase 端口提示', () => {
  it('TiDB 连接被拒 → 提示 4000 并点明 PD/状态端口', () => {
    const msg = friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:2379'), 'tidb');
    expect(msg).toContain('4000');
    expect(msg).toContain('2379');
    expect(msg).toContain('10080');
  });
  it('OceanBase 连接被拒 → 提示 2881、2883 与多租户后缀', () => {
    const msg = friendlyDbError(new Error('connect ETIMEDOUT 10.0.0.1:2883'), 'oceanbase');
    expect(msg).toContain('2881');
    expect(msg).toContain('2883');
    expect(msg).toContain('@tenant');
  });
  it('同族其它类型不串提示', () => {
    expect(
      friendlyDbError(new Error('connect ECONNREFUSED 127.0.0.1:3306'), 'mysql')
    ).not.toContain('4000');
  });
});

describe('friendlyDbError MySQL 协议族 Access denied', () => {
  const real =
    "ER_ACCESS_DENIED_ERROR: Access denied for user 'root'@'172.17.0.1' (using password: YES)";
  it('mysql / tidb 真实报错 → 中文认证提示（不再漏成英文原文）', () => {
    expect(friendlyDbError(new Error(real), 'mysql')).toContain('认证失败');
    expect(friendlyDbError(new Error(real), 'tidb')).toContain('认证失败');
  });
  it('oceanbase 真实报错 → 带多租户后缀提示', () => {
    const msg = friendlyDbError(new Error(real), 'oceanbase');
    expect(msg).toContain('认证失败');
    expect(msg).toContain('@tenant');
  });
});
