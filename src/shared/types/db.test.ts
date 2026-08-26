import { describe, expect, it } from 'vitest';
import { DORIS_SYSTEM_DBS, dbKindMeta, isMysqlFamily } from './db';

describe('isMysqlFamily', () => {
  it('mysql / mariadb / doris 属 MySQL 协议族', () => {
    expect(isMysqlFamily('mysql')).toBe(true);
    expect(isMysqlFamily('mariadb')).toBe(true);
    expect(isMysqlFamily('doris')).toBe(true);
  });
  it('其余类型不属 MySQL 协议族', () => {
    expect(isMysqlFamily('postgres')).toBe(false);
    expect(isMysqlFamily('clickhouse')).toBe(false);
    expect(isMysqlFamily('redis')).toBe(false);
  });
});

describe('Doris 元数据', () => {
  it('dbKindMeta 返回 Doris 默认端口（FE query 端口 9030）', () => {
    const meta = dbKindMeta('doris');
    expect(meta.kind).toBe('doris');
    expect(meta.defaultPort).toBe(9030);
    expect(meta.needsUser).toBe(true);
    expect(meta.needsPassword).toBe(true);
  });
  it('Doris 系统库含内部元数据库 __internal_schema', () => {
    expect(DORIS_SYSTEM_DBS).toContain('information_schema');
    expect(DORIS_SYSTEM_DBS).toContain('mysql');
    expect(DORIS_SYSTEM_DBS).toContain('__internal_schema');
  });
});
