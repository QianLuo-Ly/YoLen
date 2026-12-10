import { describe, expect, it } from 'vitest';
import type { DbKind } from '@shared/types';
import {
  buildDeleteSql,
  buildSelectSql,
  buildUpdateSql,
  buildWhereClause,
  escapeSql,
  splitSqlStatements,
  sqlLiteral,
  sqlLiteralFor,
  tableRef
} from './sql';

/** 全部关系型类型（方言矩阵遍历用：加新类型漏分支时，这里立刻暴露） */
const ALL_KINDS: DbKind[] = [
  'mysql',
  'mariadb',
  'doris',
  'postgres',
  'oracle',
  'dm',
  'mssql',
  'clickhouse',
  'sqlite'
];

describe('escapeSql（按类型转义字符串字面量）', () => {
  it('MySQL 协议族：单引号双写 + 反斜杠双写', () => {
    for (const kind of ['mysql', 'mariadb', 'doris'] as const) {
      expect(escapeSql(kind, "O'Brien")).toBe("O''Brien");
      // 反斜杠是转义符：必须同时转义，防 `\'` 中和引号转义导致注入
      expect(escapeSql(kind, 'a\\b')).toBe('a\\\\b');
      expect(escapeSql(kind, "a\\b'c")).toBe("a\\\\b''c");
    }
  });
  it('PG / SQLite / MSSQL / Oracle / 达梦：仅单引号双写，反斜杠是字面量', () => {
    for (const kind of ['postgres', 'sqlite', 'mssql', 'oracle', 'dm'] as const) {
      expect(escapeSql(kind, "O'Brien")).toBe("O''Brien");
      expect(escapeSql(kind, 'a\\b')).toBe('a\\b');
    }
  });
  it('ClickHouse：反斜杠与单引号都按反斜杠风格转义', () => {
    expect(escapeSql('clickhouse', "a\\b'c")).toBe("a\\\\b\\'c");
  });
  it('方言矩阵：所有类型都能安全转义（不抛错）', () => {
    for (const kind of ALL_KINDS) {
      expect(escapeSql(kind, 'plain')).toBe('plain');
      expect(typeof escapeSql(kind, "a'b\\c")).toBe('string');
    }
  });
});

describe('tableRef（按类型拼表引用）', () => {
  it('MySQL 协议族 + ClickHouse：`库`.`表`', () => {
    for (const kind of ['mysql', 'mariadb', 'doris', 'clickhouse'] as const) {
      expect(tableRef(kind, 'db', 't')).toBe('`db`.`t`');
    }
  });
  it('SQL Server：三段式 [库].[schema].[表]（缺省 dbo）', () => {
    expect(tableRef('mssql', 'db', 't')).toBe('[db].[dbo].[t]');
    expect(tableRef('mssql', 'db', 't', 's')).toBe('[db].[s].[t]');
  });
  it('SQLite：仅表名（无库/schema 概念）', () => {
    expect(tableRef('sqlite', 'db', 't')).toBe('"t"');
  });
  it('Oracle：schema 即 owner，"库"."表"', () => {
    expect(tableRef('oracle', 'db', 't')).toBe('"db"."t"');
  });
  it('达梦：schema 即模式，"库"."表"（与 Oracle 同形）', () => {
    expect(tableRef('dm', 'db', 't')).toBe('"db"."t"');
  });
  it('PostgreSQL："schema"."表"（缺省 public）', () => {
    expect(tableRef('postgres', 'db', 't')).toBe('"public"."t"');
    expect(tableRef('postgres', 'db', 't', 's')).toBe('"s"."t"');
  });
});

describe('sqlLiteral / sqlLiteralFor（值 → SQL 字面量）', () => {
  it('NULL / 数字 / NaN', () => {
    expect(sqlLiteral('mysql', null)).toBe('NULL');
    expect(sqlLiteral('mysql', undefined)).toBe('NULL');
    expect(sqlLiteral('mysql', 42)).toBe('42');
    expect(sqlLiteral('mysql', NaN)).toBe('NULL');
  });
  it('字符串按类型转义；SQL Server 加 N 前缀防 Unicode 改写', () => {
    expect(sqlLiteral('mysql', "x'y")).toBe("'x''y'");
    expect(sqlLiteral('mysql', 'a\\b')).toBe("'a\\\\b'");
    expect(sqlLiteral('postgres', 'a\\b')).toBe("'a\\b'");
    expect(sqlLiteral('mssql', 'x')).toBe("N'x'");
  });
  it('对象序列化为 JSON 文本', () => {
    expect(sqlLiteral('mysql', { a: 1 })).toBe('\'{"a":1}\'');
  });
  it('PostgreSQL 类型化字面量：bytea 十六进制与数组（普通元素不加引号，含特殊字符才包裹）', () => {
    expect(sqlLiteralFor('postgres', '0xdead', 'bytea')).toBe("'\\xdead'");
    expect(sqlLiteralFor('postgres', 'nothex', 'bytea')).toBe("'nothex'");
    expect(sqlLiteralFor('postgres', [1, 2], 'int[]')).toBe("'{1,2}'");
    expect(sqlLiteralFor('postgres', '["a","b"]', 'text[]')).toBe("'{a,b}'");
    // 元素含空格/逗号等特殊字符时按 PG 规则引号包裹
    expect(sqlLiteralFor('postgres', '["a b","c,d"]', 'text[]')).toBe('\'{"a b","c,d"}\'');
  });
  it('非 PostgreSQL 忽略类型化分支（回退通用）', () => {
    expect(sqlLiteralFor('mysql', '0xdead', 'bytea')).toBe("'0xdead'");
  });
});

describe('buildSelectSql（分页查询 SQL 生成）', () => {
  it('MySQL 协议族 / ClickHouse / SQLite：LIMIT/OFFSET', () => {
    for (const kind of ['mysql', 'mariadb', 'doris', 'clickhouse', 'sqlite'] as const) {
      expect(buildSelectSql(kind, 'db', 't', '', null, 0)).toContain('LIMIT 200 OFFSET 0');
    }
    expect(buildSelectSql('doris', 'db', 't', '', null, 100, '', '', 50)).toBe(
      'SELECT * FROM `db`.`t` LIMIT 50 OFFSET 100'
    );
  });
  it('SQL Server：OFFSET-FETCH，无排序时补 ORDER BY (SELECT NULL)', () => {
    expect(buildSelectSql('mssql', 'db', 't', '', null, 0)).toBe(
      'SELECT * FROM [db].[dbo].[t] ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 200 ROWS ONLY'
    );
  });
  it('Oracle：OFFSET-FETCH（不强制 ORDER BY）', () => {
    expect(buildSelectSql('oracle', 'db', 't', '', null, 0)).toBe(
      'SELECT * FROM "db"."t" OFFSET 0 ROWS FETCH NEXT 200 ROWS ONLY'
    );
  });
  it('达梦：LIMIT/OFFSET（实测 DM8 支持，不走 Oracle 的 OFFSET-FETCH）', () => {
    expect(buildSelectSql('dm', 'db', 't', '', null, 0)).toBe(
      'SELECT * FROM "db"."t" LIMIT 200 OFFSET 0'
    );
  });
  it('WHERE / 排序 / 分页组合', () => {
    expect(buildSelectSql('mysql', 'db', 't', '', null, 0, '`age` > 18', '`name` ASC', 50)).toBe(
      'SELECT * FROM `db`.`t` WHERE `age` > 18 ORDER BY `name` ASC LIMIT 50 OFFSET 0'
    );
    expect(buildSelectSql('postgres', 'db', 't', 's', { col: 'id', dir: 'DESC' }, 0)).toBe(
      'SELECT * FROM "s"."t" ORDER BY "id" DESC LIMIT 200 OFFSET 0'
    );
  });
  it('方言矩阵：所有类型都能生成分页查询（漏分支立刻报错）', () => {
    for (const kind of ALL_KINDS) {
      const sql = buildSelectSql(kind, 'db', 't', '', null, 0);
      expect(sql).toContain('SELECT * FROM');
      if (kind === 'mssql' || kind === 'oracle') {
        expect(sql).toMatch(/OFFSET 0 ROWS FETCH NEXT 200 ROWS ONLY/);
      } else {
        expect(sql).toMatch(/LIMIT 200 OFFSET 0/);
      }
    }
  });
});

describe('buildWhereClause / buildDeleteSql / buildUpdateSql（行定位与写语句）', () => {
  it('WHERE：NULL 用 IS NULL，其余等值（按类型引用列名）', () => {
    expect(buildWhereClause('mysql', ['id', 'name'], { id: 1, name: null })).toBe(
      '`id` = 1 AND `name` IS NULL'
    );
    expect(buildWhereClause('doris', ['id'], { id: 'a\\b' })).toBe("`id` = 'a\\\\b'");
  });
  it('DELETE：优先主键列定位', () => {
    expect(buildDeleteSql('mysql', 'db', 't', ['id', 'name'], { id: 1, name: 'x' }, ['id'])).toBe(
      'DELETE FROM `db`.`t` WHERE `id` = 1'
    );
    expect(buildDeleteSql('doris', 'db', 't', ['id'], { id: 1 })).toBe(
      'DELETE FROM `db`.`t` WHERE `id` = 1'
    );
  });
  it('UPDATE：ClickHouse 走 ALTER TABLE mutation，其余标准 UPDATE', () => {
    expect(buildUpdateSql('mysql', 'db', 't', '', ["`name` = 'x'"], '`id` = 1')).toBe(
      "UPDATE `db`.`t` SET `name` = 'x' WHERE `id` = 1"
    );
    expect(buildUpdateSql('clickhouse', 'db', 't', '', ["`name` = 'x'"], '`id` = 1')).toBe(
      "ALTER TABLE `db`.`t` UPDATE `name` = 'x' WHERE `id` = 1"
    );
  });
});

describe('splitSqlStatements（分号切分，感知引号与注释）', () => {
  it('字符串与注释内的分号不误切（注释文本保留在所属语句内）', () => {
    // 行注释内的分号不切分；注释作为语句前缀随该语句保留（对执行无害，SELECT 2 正常执行）
    expect(splitSqlStatements("SELECT 1; SELECT 'a;b'; -- c;\nSELECT 2")).toEqual([
      'SELECT 1',
      "SELECT 'a;b'",
      '-- c;\nSELECT 2'
    ]);
  });
  it('块注释与反引号内的分号不误切', () => {
    expect(splitSqlStatements('SELECT `a;b` FROM t /* x;y */; UPDATE t SET a = 1')).toEqual([
      'SELECT `a;b` FROM t /* x;y */',
      'UPDATE t SET a = 1'
    ]);
  });
  it('`#` 注释仅 MySQL 协议族生效；PostgreSQL 的 # 是异或运算符不得截断', () => {
    // kind 省略保持旧行为（# 当注释；注释文本按 -- 同样约定保留在语句内）
    expect(splitSqlStatements('SELECT 1 # c\n; SELECT 2')).toEqual(['SELECT 1 # c', 'SELECT 2']);
    expect(splitSqlStatements('SELECT 1 # c\n; SELECT 2', 'mysql')).toEqual([
      'SELECT 1 # c',
      'SELECT 2'
    ]);
    // PG：# 是运算符，整条语句必须原样保留
    expect(splitSqlStatements('SELECT a # b FROM t; SELECT 2', 'postgres')).toEqual([
      'SELECT a # b FROM t',
      'SELECT 2'
    ]);
  });
});
