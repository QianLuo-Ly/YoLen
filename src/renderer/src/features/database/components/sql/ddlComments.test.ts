import { describe, expect, it } from 'vitest';
import { appendDdlComments } from './ddlComments';

const MYSQL_DDL = `CREATE TABLE \`users\` (
  \`id\` int NOT NULL,
  \`name\` varchar(64) DEFAULT 'a,b',
  \`note\` varchar(10) COMMENT '已有',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB;`;

describe('appendDdlComments（字段描述拼进 DDL）', () => {
  it('MySQL：列定义行尾内联 COMMENT，跳过已有注释与未命中列', () => {
    const out = appendDdlComments({
      sql: MYSQL_DDL,
      kind: 'mysql',
      database: 'app',
      table: 'users',
      fields: [
        { name: 'id', comment: '编号' },
        { name: 'name', comment: "名称'含引号" },
        { name: 'note', comment: '新描述' },
        { name: 'missing', comment: '不存在' }
      ]
    });
    expect(out).toContain('`id` int NOT NULL COMMENT \'编号\',');
    expect(out).toContain('`name` varchar(64) DEFAULT \'a,b\' COMMENT \'名称\'\'含引号\',');
    // 已有 COMMENT 不重复追加
    expect(out).toContain('`note` varchar(10) COMMENT \'已有\',');
    expect(out).not.toContain('新描述');
    expect(out).not.toContain('不存在');
    // 约束行不受影响
    expect(out).toContain('  PRIMARY KEY (`id`)');
  });

  it('MySQL：默认值字符串里出现 COMMENT 字样不误判为已有列注释', () => {
    const sql = 'CREATE TABLE `t` (\n  `a` varchar(20) DEFAULT \'COMMENT\',\n  `b` int\n);';
    const out = appendDdlComments({
      sql,
      kind: 'mariadb',
      database: 'd',
      table: 't',
      fields: [{ name: 'a', comment: '甲' }]
    });
    expect(out).toContain('`a` varchar(20) DEFAULT \'COMMENT\' COMMENT \'甲\',');
  });

  it('达梦 / Oracle / PostgreSQL：末尾追加 COMMENT ON COLUMN', () => {
    const dmSql = 'CREATE TABLE "YUDIAN"."T1" (\n  "ID" INT NOT NULL,\n  "NAME" VARCHAR2(20)\n);';
    const dm = appendDdlComments({
      sql: dmSql,
      kind: 'dm',
      database: 'YUDIAN',
      table: 'T1',
      fields: [
        { name: 'ID', comment: '主键' },
        { name: 'NAME', comment: "名称's" },
        { name: 'NONE', comment: '   ' }
      ]
    });
    expect(dm).toBe(
      `${dmSql}\nCOMMENT ON COLUMN "YUDIAN"."T1"."ID" IS '主键';\n` +
        `COMMENT ON COLUMN "YUDIAN"."T1"."NAME" IS '名称''s';`
    );

    const pg = appendDdlComments({
      sql: 'CREATE TABLE public.users (id integer);',
      kind: 'postgres',
      database: 'app',
      table: 'users',
      fields: [{ name: 'id', comment: '编号' }]
    });
    expect(pg).toBe(
      'CREATE TABLE public.users (id integer);\n' +
        'COMMENT ON COLUMN "public"."users"."id" IS \'编号\';'
    );

    // 原文末尾无分号时补一个分号再追加
    const ora = appendDdlComments({
      sql: 'CREATE TABLE "S"."T" ("C" NUMBER)',
      kind: 'oracle',
      database: 'S',
      table: 'T',
      fields: [{ name: 'C', comment: '列' }]
    });
    expect(ora).toBe(
      'CREATE TABLE "S"."T" ("C" NUMBER);\nCOMMENT ON COLUMN "S"."T"."C" IS \'列\';'
    );
  });

  it('ClickHouse：追加 ALTER TABLE ... COMMENT COLUMN', () => {
    const sql = 'CREATE TABLE db.t (\n  `id` UInt32\n)\nENGINE = MergeTree\nORDER BY id;';
    const out = appendDdlComments({
      sql,
      kind: 'clickhouse',
      database: 'db',
      table: 't',
      fields: [{ name: 'id', comment: '编号' }]
    });
    expect(out).toContain("ALTER TABLE `db`.`t` COMMENT COLUMN `id` '编号';");
  });

  it('SQL Server：追加 sp_addextendedproperty 设置 MS_Description', () => {
    const sql = 'CREATE TABLE [dbo].[t] ([id] int NOT NULL);';
    const out = appendDdlComments({
      sql,
      kind: 'mssql',
      database: 'app',
      table: 't',
      schema: 'dbo',
      fields: [{ name: 'id', comment: "编号's" }]
    });
    expect(out).toContain(
      "EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'编号''s', " +
        "@level0type = N'SCHEMA', @level0name = N'dbo', " +
        "@level1type = N'TABLE', @level1name = N't', " +
        "@level2type = N'COLUMN', @level2name = N'id';"
    );
  });

  it('SQLite 无注释语法 / 无有效注释 / 空 SQL：原样返回', () => {
    const sql = 'CREATE TABLE users (id integer);';
    expect(
      appendDdlComments({
        sql,
        kind: 'sqlite',
        database: 'main',
        table: 'users',
        fields: [{ name: 'id', comment: '编号' }]
      })
    ).toBe(sql);
    expect(
      appendDdlComments({
        sql,
        kind: 'mysql',
        database: 'd',
        table: 'users',
        fields: [{ name: 'id', comment: '  ' }]
      })
    ).toBe(sql);
    expect(
      appendDdlComments({
        sql: '   ',
        kind: 'mysql',
        database: 'd',
        table: 'users',
        fields: [{ name: 'id', comment: '编号' }]
      })
    ).toBe('   ');
  });
});
