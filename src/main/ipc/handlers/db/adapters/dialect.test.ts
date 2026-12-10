import { describe, expect, it } from 'vitest';
import {
  buildSimpleDdl,
  mssqlDdlType,
  normalizeFieldRows,
  pgColumnType
} from './dialect';

describe('pgColumnType', () => {
  it('character varying 补长度 → varchar(n)', () => {
    expect(pgColumnType({ data_type: 'character varying', max_len: 20 })).toBe('varchar(20)');
    expect(pgColumnType({ data_type: 'character varying', character_maximum_length: 255 })).toBe(
      'varchar(255)'
    );
  });
  it('character 归一为 char 并补长度', () => {
    expect(pgColumnType({ data_type: 'character', max_len: 5 })).toBe('char(5)');
  });
  it('numeric/decimal 补 (precision,scale)', () => {
    expect(pgColumnType({ data_type: 'numeric', precision: 10, scale: 2 })).toBe('numeric(10,2)');
    expect(pgColumnType({ data_type: 'numeric', numeric_precision: 10, numeric_scale: 0 })).toBe(
      'numeric(10,0)'
    );
  });
  it('数组列用 udt_name 还原元素类型', () => {
    expect(pgColumnType({ data_type: 'ARRAY', udt_name: '_text' })).toBe('text[]');
    expect(pgColumnType({ data_type: 'ARRAY', udt_name: '_int4' })).toBe('int4[]');
  });
  it('普通类型原样返回', () => {
    expect(pgColumnType({ data_type: 'integer' })).toBe('integer');
    expect(pgColumnType({})).toBe('');
  });
});

describe('mssqlDdlType', () => {
  it('char/varchar/binary 补长度，-1 → max', () => {
    expect(mssqlDdlType({ type: 'varchar', max_len: 50 })).toBe('varchar(50)');
    expect(mssqlDdlType({ type: 'varchar', max_len: -1 })).toBe('varchar(max)');
  });
  it('nvarchar 长度即字符数（information_schema 已是字符数，无需 /2；/2 仅 sys.columns 字节数场景）', () => {
    expect(mssqlDdlType({ type: 'nvarchar', max_len: 100 })).toBe('nvarchar(100)');
  });
  it('decimal/numeric 补 (precision,scale)', () => {
    expect(mssqlDdlType({ type: 'decimal', precision: 18, scale: 2 })).toBe('decimal(18,2)');
  });
  it('datetime2/time 补小数秒位数', () => {
    expect(mssqlDdlType({ type: 'datetime2', dt_prec: 3 })).toBe('datetime2(3)');
    expect(mssqlDdlType({ type: 'time', dt_prec: 7 })).toBe('time(7)');
  });
  it('precision 有值但类型不带括号（int 等）', () => {
    expect(mssqlDdlType({ type: 'int', precision: 10 })).toBe('int');
  });
});

describe('buildSimpleDdl（PG / MSSQL / Oracle / 达梦 共用同一实现）', () => {
  it('PG：NOT NULL 标记为 NO，DEFAULT 与 NOT NULL 顺序保持不变', () => {
    const sql = buildSimpleDdl('postgres', [
      { name: 'id', type: 'bigint', nullable: 'NO', default: null },
      { name: 'name', type: 'varchar(50)', nullable: 'YES', default: "'guest'" },
      { name: 'created_at', type: 'timestamptz', nullable: 'NO', default: 'now()' }
    ], 'public', 'users');
    expect(sql).toBe(
      `CREATE TABLE "public"."users" (\n  "id" bigint NOT NULL,\n  "name" varchar(50) DEFAULT 'guest',\n  "created_at" timestamptz DEFAULT now() NOT NULL\n);`
    );
  });

  it('PG：owner 缺省时回退 defaultOwner=public', () => {
    const sql = buildSimpleDdl(
      'postgres',
      [{ name: 'id', type: 'int', nullable: 'NO', default: null }],
      '',
      't',
      { defaultOwner: 'public' }
    );
    expect(sql).toContain('"public"."t"');
  });

  it('列名含双引号时正确转义', () => {
    const sql = buildSimpleDdl('postgres', [{ name: 'we"ird', type: 'text', nullable: 'YES', default: null }], 'public', 't');
    expect(sql).toContain('"we""ird"');
  });

  it('MSSQL：方括号引用，owner 缺省时回退 defaultOwner=dbo', () => {
    const sql = buildSimpleDdl('mssql', [
      { name: 'id', type: 'int', nullable: 'NO', default: null },
      { name: 'note', type: 'nvarchar(max)', nullable: 'YES', default: null }
    ], '', 'orders', { defaultOwner: 'dbo' });
    expect(sql).toBe(
      `CREATE TABLE [dbo].[orders] (\n  [id] int NOT NULL,\n  [note] nvarchar(max)\n);`
    );
  });

  it('Oracle：非空标记为 N，主键列内联 PRIMARY KEY（在 DEFAULT 之前）', () => {
    const sql = buildSimpleDdl('oracle', [
      { name: 'id', type: 'NUMBER(10)', nullable: 'N', default: null },
      { name: 'name', type: 'VARCHAR2(50)', nullable: 'Y', default: "'x'" }
    ], 'SYSTEM', 'users', { notNullFlag: 'N', pkCols: new Set(['id']) });
    expect(sql).toBe(
      `CREATE TABLE "SYSTEM"."users" (\n  "id" NUMBER(10) PRIMARY KEY NOT NULL,\n  "name" VARCHAR2(50) DEFAULT 'x'\n);`
    );
  });

  it('达梦：非空标记为 N，双引号引用（大小写敏感）', () => {
    const sql = buildSimpleDdl('dm', [
      { name: 'ID', type: 'INT', nullable: 'N', default: null },
      { name: 'NAME', type: 'VARCHAR(50)', nullable: 'Y', default: "'x'" }
    ], 'SYSDBA', 'T1', { notNullFlag: 'N', pkCols: new Set(['ID']) });
    expect(sql).toBe(
      `CREATE TABLE "SYSDBA"."T1" (\n  "ID" INT PRIMARY KEY NOT NULL,\n  "NAME" VARCHAR(50) DEFAULT 'x'\n);`
    );
  });
});

describe('normalizeFieldRows', () => {
  it('MySQL：Key=PRI 标记主键，Extra 含 auto_increment 标记自增，__pk_order 补序号', () => {
    // 输入形状与 mysqlFamily 适配器注入的 __pk_order / __auto_inc 一致
    const fields = normalizeFieldRows('mysql', [
      {
        Field: 'id',
        Type: 'int',
        Key: 'PRI',
        Extra: 'auto_increment',
        __pk_order: 1,
        __auto_inc: 'true'
      },
      {
        Field: 'name',
        Type: 'varchar(50)',
        Key: '',
        Extra: '',
        __pk_order: undefined,
        __auto_inc: 'false'
      }
    ]);
    expect(fields[0]).toMatchObject({
      name: 'id',
      type: 'int',
      isPrimary: true,
      primaryOrder: 1,
      isAutoIncrement: true
    });
    expect(fields[1]).toMatchObject({ name: 'name', isPrimary: false, isAutoIncrement: false });
  });
  it('Doris：Unique Key 模型 Key=UNI 视为主键', () => {
    const fields = normalizeFieldRows('doris', [{ Field: 'id', Key: 'UNI' }]);
    expect(fields[0].isPrimary).toBe(true);
  });
  it('PostgreSQL：is_primary 布尔 + primary_order + is_identity', () => {
    const fields = normalizeFieldRows('postgres', [
      { name: 'id', type: 'integer', is_primary: true, primary_order: 2, is_identity: 'YES' },
      { name: 'name', type: 'text', is_primary: false, primary_order: null }
    ]);
    expect(fields[0]).toMatchObject({
      name: 'id',
      isPrimary: true,
      primaryOrder: 2,
      isAutoIncrement: true
    });
    expect(fields[1].isPrimary).toBe(false);
  });
  it('SQLite：INTEGER PRIMARY KEY（pk>0 且 integer 类型）自动生成', () => {
    const fields = normalizeFieldRows('sqlite', [
      { name: 'id', type: 'INTEGER', pk: 1 },
      { name: 'name', type: 'TEXT', pk: 0 }
    ]);
    expect(fields[0]).toMatchObject({
      name: 'id',
      isPrimary: true,
      primaryOrder: 1,
      isAutoIncrement: true
    });
    expect(fields[1].isPrimary).toBe(false);
  });
  it('ClickHouse：default_kind 非空（服务器生成列）视同自增', () => {
    const fields = normalizeFieldRows('clickhouse', [
      { name: 'ts', type: 'DateTime', is_primary: 0, default_kind: 'DEFAULT' },
      { name: 'v', type: 'String', is_primary: 0, default_kind: '' }
    ]);
    expect(fields[0].isAutoIncrement).toBe(true);
    expect(fields[1].isAutoIncrement).toBe(false);
  });
});
