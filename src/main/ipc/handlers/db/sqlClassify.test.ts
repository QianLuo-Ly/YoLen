import { describe, expect, it } from 'vitest';
import { isResultQuery } from './sqlClassify';

describe('isResultQuery（ClickHouse 语句分流）', () => {
  it('返回结果集的语句 → true', () => {
    expect(isResultQuery('SELECT 1')).toBe(true);
    expect(isResultQuery('select * from t')).toBe(true);
    expect(isResultQuery('SHOW TABLES')).toBe(true);
    expect(isResultQuery('DESCRIBE t')).toBe(true);
    expect(isResultQuery('DESC t')).toBe(true);
    expect(isResultQuery('EXPLAIN SELECT 1')).toBe(true);
    expect(isResultQuery('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true);
  });
  it('DDL/写操作 → false', () => {
    expect(isResultQuery('INSERT INTO t VALUES (1)')).toBe(false);
    expect(isResultQuery('CREATE TABLE t (id Int32)')).toBe(false);
    expect(isResultQuery('ALTER TABLE t ADD COLUMN x String')).toBe(false);
    expect(isResultQuery('DELETE FROM t')).toBe(false);
    expect(isResultQuery('UPDATE t SET x = 1')).toBe(false);
    expect(isResultQuery('DROP TABLE t')).toBe(false);
  });
  it('前导注释 / 括号不干扰判定（防结果集静默丢失）', () => {
    expect(isResultQuery('-- 说明\nSELECT 1')).toBe(true);
    expect(isResultQuery('# 说明\nSELECT 1')).toBe(true);
    expect(isResultQuery('/* 块注释 */ SELECT 1')).toBe(true);
    expect(isResultQuery('(SELECT 1)')).toBe(true);
    expect(isResultQuery('  \n\t SELECT 1')).toBe(true);
  });
  it('空串 / 纯空白 → false', () => {
    expect(isResultQuery('')).toBe(false);
    expect(isResultQuery('   ')).toBe(false);
    expect(isResultQuery('-- 只有注释')).toBe(false);
  });
});
