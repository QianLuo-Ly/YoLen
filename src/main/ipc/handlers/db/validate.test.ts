import { describe, expect, it } from 'vitest';
import {
  checkConnectConfig,
  checkEsPayload,
  checkId,
  checkMongoPayload,
  checkName,
  checkOffset,
  checkOptionalString,
  checkPort,
  checkSql
} from './validate';

describe('checkName / checkId / checkOptionalString', () => {
  it('合法名称通过', () => {
    expect(checkName('users', '表名')).toBeNull();
    expect(checkId('conn-123')).toBeNull();
  });
  it('空 / 纯空白拒绝', () => {
    expect(checkName('', '表名')).toBe('表名不能为空');
    expect(checkName('   ', '表名')).toBe('表名不能为空');
    expect(checkId('')).toBe('连接 id不能为空');
  });
  it('非字符串拒绝', () => {
    expect(checkName(123 as unknown as string, '表名')).toBe('表名类型不合法');
    expect(checkName(null as unknown as string, '表名')).toBe('表名类型不合法');
  });
  it('超长拒绝（含自定义上限）', () => {
    expect(checkName('a'.repeat(254), '表名')).toBe('表名超长（上限 253 字符）');
    expect(checkName('a'.repeat(5), '表名', 4)).toBe('表名超长（上限 4 字符）');
  });
  it('可选字符串：undefined/null/空串合法，非字符串/超长拒绝', () => {
    expect(checkOptionalString(undefined, 'schema 名')).toBeNull();
    expect(checkOptionalString(null, 'schema 名')).toBeNull();
    expect(checkOptionalString('', 'schema 名')).toBeNull();
    expect(checkOptionalString('public', 'schema 名')).toBeNull();
    expect(checkOptionalString(42 as unknown as string, 'schema 名')).toBe('schema 名类型不合法');
    expect(checkOptionalString('a'.repeat(1024 * 1024 + 1), 'schema 名')).toBe(
      'schema 名超长（上限 1048576 字符）'
    );
  });
});

describe('checkSql', () => {
  it('普通 SQL 通过', () => {
    expect(checkSql('SELECT 1')).toBeNull();
    expect(checkSql('')).toBeNull(); // 空串交给驱动报错，非安全问题
  });
  it('非字符串拒绝', () => {
    expect(checkSql(42 as unknown as string)).toBe('SQL 类型不合法');
  });
  it('超过 5MB 拒绝', () => {
    const big = 'SELECT '.repeat(1024 * 1024); // ~7MB
    expect(checkSql(big)).toBe('SQL 超长（上限 5MB）');
  });
});

describe('checkPort', () => {
  it('1-65535 通过', () => {
    expect(checkPort(3306)).toBeNull();
    expect(checkPort(1)).toBeNull();
    expect(checkPort(65535)).toBeNull();
  });
  it('越界 / 非数字 / NaN 拒绝', () => {
    expect(checkPort(0)).toBe('端口超出范围（1-65535）');
    expect(checkPort(70000)).toBe('端口超出范围（1-65535）');
    expect(checkPort(-1)).toBe('端口超出范围（1-65535）');
    expect(checkPort('3306' as unknown as number)).toBe('端口不合法');
    expect(checkPort(NaN)).toBe('端口不合法');
  });
  it('allowZero：文件型数据库（SQLite port=0）通过', () => {
    expect(checkPort(0, true)).toBeNull();
  });
});

describe('checkOffset', () => {
  it('缺省 / 非负通过', () => {
    expect(checkOffset(undefined)).toBeNull();
    expect(checkOffset(0)).toBeNull();
    expect(checkOffset(1000)).toBeNull();
  });
  it('负数 / 非数字 / 超上限拒绝', () => {
    expect(checkOffset(-1)).toBe('分页 offset 不合法');
    expect(checkOffset('1' as unknown as number)).toBe('分页 offset 不合法');
    expect(checkOffset(10_000_001)).toBe('分页 offset 超出范围');
  });
});

describe('checkConnectConfig', () => {
  const validMysql = {
    id: 'c1',
    name: '本地库',
    kind: 'mysql',
    host: 'localhost',
    port: 3306,
    user: 'root',
    password: 'enc:xxx',
    databases: ['app']
  };
  it('合法配置（MySQL）通过', () => {
    expect(checkConnectConfig(validMysql)).toBeNull();
  });
  it('非对象 / 缺 id 拒绝', () => {
    expect(checkConnectConfig(null)).toBe('连接配置不合法');
    expect(checkConnectConfig('x')).toBe('连接配置不合法');
    expect(checkConnectConfig({ ...validMysql, id: '' })).toBe('连接 id不能为空');
  });
  it('未知 kind 拒绝（白名单）', () => {
    expect(checkConnectConfig({ ...validMysql, kind: 'cassandra' })).toBe(
      '不支持的数据库类型：cassandra'
    );
  });
  it('端口越界拒绝', () => {
    expect(checkConnectConfig({ ...validMysql, port: 99999 })).toBe('端口超出范围（1-65535）');
  });
  it('SQLite：无 host/port，校验 filePath', () => {
    expect(
      checkConnectConfig({
        id: 'c2',
        name: '',
        kind: 'sqlite',
        filePath: 'C:\\data\\app.db',
        password: '',
        databases: []
      })
    ).toBeNull();
    expect(
      checkConnectConfig({
        id: 'c2',
        name: '',
        kind: 'sqlite',
        filePath: 42,
        password: '',
        databases: []
      })
    ).toBe('文件路径类型不合法');
  });
  it('密码超长拒绝', () => {
    expect(checkConnectConfig({ ...validMysql, password: 'a'.repeat(1_400_001) })).toBe('密码超长');
  });
  it('数据库列表元素非法拒绝', () => {
    expect(checkConnectConfig({ ...validMysql, databases: [42] })).toBe('数据库名类型不合法');
  });
  it('SSL 非布尔拒绝', () => {
    expect(checkConnectConfig({ ...validMysql, ssl: 'yes' })).toBe('SSL 配置类型不合法');
    expect(checkConnectConfig({ ...validMysql, ssl: true })).toBeNull();
  });
  it('TLS 扩展字段（校验策略 + CA / 客户端证书 / 客户端私钥）', () => {
    // 完整合法组合：严格校验 + CA + mTLS
    expect(
      checkConnectConfig({
        ...validMysql,
        ssl: true,
        tlsMode: 'verify',
        tlsCa: 'enc:CA==',
        tlsClientCert: 'enc:CERT==',
        tlsClientKey: 'enc:KEY=='
      })
    ).toBeNull();
    // 策略白名单
    expect(checkConnectConfig({ ...validMysql, ssl: true, tlsMode: 'strict' })).toBe(
      '不支持的 TLS 校验策略：strict'
    );
    // 类型与长度
    expect(checkConnectConfig({ ...validMysql, ssl: true, tlsCa: 42 })).toBe('CA 证书类型不合法');
    expect(checkConnectConfig({ ...validMysql, ssl: true, tlsClientKey: 42 })).toBe(
      '客户端私钥类型不合法'
    );
    // 未启用 SSL 也照样校验结构（入口拦截，与是否生效无关）
    expect(checkConnectConfig({ ...validMysql, ssl: false, tlsMode: 'nope' })).toBe(
      '不支持的 TLS 校验策略：nope'
    );
  });
});

describe('checkMongoPayload', () => {
  it('insert 需 JSON 对象', () => {
    expect(checkMongoPayload('insert', { name: 'x' })).toBeNull();
    expect(checkMongoPayload('insert', null)).toBe('插入载荷不合法（需 JSON 对象）');
  });
  it('update 需 { _id, doc }', () => {
    expect(checkMongoPayload('update', { _id: '1', doc: { a: 1 } })).toBeNull();
    expect(checkMongoPayload('update', { _id: '1' })).toBe('更新载荷不合法（需 { _id, doc }）');
  });
  it('delete 需 { _id }', () => {
    expect(checkMongoPayload('delete', { _id: '1' })).toBeNull();
    expect(checkMongoPayload('delete', {})).toBe('删除载荷不合法（需 { _id }）');
  });
  it('集合/库管理操作忽略载荷', () => {
    expect(checkMongoPayload('createCollection', null)).toBeNull();
    expect(checkMongoPayload('dropCollection', null)).toBeNull();
    expect(checkMongoPayload('dropDatabase', null)).toBeNull();
  });
  it('未知 op 不在此处拦截（由 handler 白名单先行）', () => {
    expect(checkMongoPayload('evil', null)).toBeNull();
  });
});

describe('checkEsPayload', () => {
  it('insert 需 JSON 对象', () => {
    expect(checkEsPayload('insert', { a: 1 })).toBeNull();
    expect(checkEsPayload('insert', 'x')).toBe('插入载荷不合法（需 JSON 对象）');
  });
  it('update 需 { _id: string, doc }（_id 恒为 string）', () => {
    expect(checkEsPayload('update', { _id: '1', doc: { a: 1 } })).toBeNull();
    expect(checkEsPayload('update', { _id: 1, doc: { a: 1 } })).toBe(
      '更新载荷不合法（需 { _id: string, doc }）'
    );
  });
  it('delete 需 { _id: string }', () => {
    expect(checkEsPayload('delete', { _id: '1' })).toBeNull();
    expect(checkEsPayload('delete', { _id: 1 })).toBe('删除载荷不合法（需 { _id: string }）');
  });
  it('deleteIndex 忽略载荷', () => {
    expect(checkEsPayload('deleteIndex', null)).toBeNull();
  });
});
