import { describe, expect, it } from 'vitest';
import type { DbKind } from '@shared/types';
import {
  buildDeleteAllStatement,
  buildImportStatements,
  clampBatchSize,
  clampBatchSizeFor,
  effectiveColumns,
  IMPORT_BATCH_DEFAULT,
  importTableRef,
  importTransaction,
  projectRow,
  supportsMultiRowInsert
} from './importSql';

const ALL_RELATIONAL: DbKind[] = [
  'mysql',
  'mariadb',
  'doris',
  'postgres',
  'oracle',
  'mssql',
  'clickhouse',
  'sqlite'
];

describe('importTableRef', () => {
  it('MySQL 协议族 / ClickHouse：库.表（反引号）', () => {
    expect(importTableRef('mysql', 'shop', '', 'orders')).toBe('`shop`.`orders`');
    expect(importTableRef('doris', 'shop', '', 'orders')).toBe('`shop`.`orders`');
    expect(importTableRef('clickhouse', 'shop', '', 'orders')).toBe('`shop`.`orders`');
  });
  it('PostgreSQL：schema.表（双引号，缺省 public）', () => {
    expect(importTableRef('postgres', 'app', 'public', 'orders')).toBe('"public"."orders"');
    expect(importTableRef('postgres', 'app', '', 'orders')).toBe('"public"."orders"');
  });
  it('SQL Server：库.schema.表（方括号）', () => {
    expect(importTableRef('mssql', 'app', 'dbo', 'orders')).toBe('[app].[dbo].[orders]');
  });
  it('Oracle：owner.表（双引号）', () => {
    expect(importTableRef('oracle', 'SCOTT', '', 'EMP')).toBe('"SCOTT"."EMP"');
  });
  it('SQLite：仅表名', () => {
    expect(importTableRef('sqlite', 'main', '', 'orders')).toBe('"orders"');
  });
  it('标识符内的引号双写转义（防注入）', () => {
    expect(importTableRef('mysql', 'db', '', 'a`b')).toBe('`db`.`a``b`');
  });
});

describe('buildImportStatements（占位符按方言）', () => {
  it('MySQL：多行 VALUES，占位符 ?', () => {
    const stmts = buildImportStatements(
      'mysql',
      '`db`.`t`',
      ['a', 'b'],
      [
        ['1', 'x'],
        ['2', 'y']
      ],
      true
    );
    expect(stmts).toHaveLength(1);
    expect(stmts[0].sql).toBe('INSERT INTO `db`.`t` (`a`, `b`) VALUES (?, ?), (?, ?)');
    expect(stmts[0].params).toEqual(['1', 'x', '2', 'y']);
  });
  it('PostgreSQL：$n 占位符', () => {
    const stmts = buildImportStatements('postgres', '"public"."t"', ['a', 'b'], [['1', 'x']], true);
    expect(stmts[0].sql).toBe('INSERT INTO "public"."t" ("a", "b") VALUES ($1, $2)');
    expect(stmts[0].params).toEqual(['1', 'x']);
  });
  it('SQL Server：@pn 占位符（对齐 connMssql 的 input 命名）', () => {
    const stmts = buildImportStatements('mssql', '[db].[dbo].[t]', ['a', 'b'], [['1', 'x']], true);
    expect(stmts[0].sql).toBe('INSERT INTO [db].[dbo].[t] ([a], [b]) VALUES (@p0, @p1)');
    expect(stmts[0].params).toEqual(['1', 'x']);
  });
  it('Oracle：:n 占位符且逐行一条语句（不支持多行 VALUES）', () => {
    const stmts = buildImportStatements(
      'oracle',
      '"S"."T"',
      ['a'],
      [['1'], ['2']],
      supportsMultiRowInsert('oracle')
    );
    expect(stmts).toHaveLength(2);
    expect(stmts[0].sql).toBe('INSERT INTO "S"."T" ("a") VALUES (:1)');
    expect(stmts[1].params).toEqual(['2']);
  });
  it('ClickHouse：{pn:String} 命名占位符', () => {
    const stmts = buildImportStatements('clickhouse', '`db`.`t`', ['a'], [['1']], true);
    expect(stmts[0].sql).toBe('INSERT INTO `db`.`t` (`a`) VALUES ({p0:String})');
  });
  it('SQLite：? 占位符', () => {
    const stmts = buildImportStatements('sqlite', '"t"', ['a'], [['1']], true);
    expect(stmts[0].sql).toBe('INSERT INTO "t" ("a") VALUES (?)');
  });
  it('空值写为 NULL 字面量且不占占位符序号', () => {
    const stmts = buildImportStatements(
      'postgres',
      '"public"."t"',
      ['a', 'b', 'c'],
      [['1', null, '3']],
      true
    );
    expect(stmts[0].sql).toBe('INSERT INTO "public"."t" ("a", "b", "c") VALUES ($1, NULL, $2)');
    expect(stmts[0].params).toEqual(['1', '3']);
  });
  it('空列或空行返回空数组（不生成非法 SQL）', () => {
    expect(buildImportStatements('mysql', '`t`', [], [['1']], true)).toEqual([]);
    expect(buildImportStatements('mysql', '`t`', ['a'], [], true)).toEqual([]);
  });
});

describe('buildDeleteAllStatement', () => {
  it('常规类型用 DELETE FROM（可回滚，非 MySQL 的隐式提交 TRUNCATE）', () => {
    expect(buildDeleteAllStatement('mysql', '`db`.`t`')).toBe('DELETE FROM `db`.`t`');
    expect(buildDeleteAllStatement('postgres', '"public"."t"')).toBe('DELETE FROM "public"."t"');
    expect(buildDeleteAllStatement('sqlite', '"t"')).toBe('DELETE FROM "t"');
  });
  it('ClickHouse 用 TRUNCATE TABLE', () => {
    expect(buildDeleteAllStatement('clickhouse', '`db`.`t`')).toBe('TRUNCATE TABLE `db`.`t`');
  });
});

describe('importTransaction', () => {
  it('MySQL 协议族用 START TRANSACTION', () => {
    expect(importTransaction('mysql')).toEqual({
      begin: 'START TRANSACTION',
      commit: 'COMMIT',
      rollback: 'ROLLBACK'
    });
  });
  it('PostgreSQL / SQLite 用 BEGIN', () => {
    expect(importTransaction('postgres').begin).toBe('BEGIN');
    expect(importTransaction('sqlite').begin).toBe('BEGIN');
  });
  it('SQL Server 用 BEGIN TRANSACTION', () => {
    expect(importTransaction('mssql').begin).toBe('BEGIN TRANSACTION');
  });
  it('Oracle 无 BEGIN（隐式事务），仅 COMMIT/ROLLBACK', () => {
    expect(importTransaction('oracle')).toEqual({
      begin: null,
      commit: 'COMMIT',
      rollback: 'ROLLBACK'
    });
  });
  it('ClickHouse 无事务', () => {
    expect(importTransaction('clickhouse')).toEqual({
      begin: null,
      commit: null,
      rollback: null
    });
  });
});

describe('clampBatchSize', () => {
  it('缺省 / 非数值回退默认值', () => {
    expect(clampBatchSize(undefined)).toBe(IMPORT_BATCH_DEFAULT);
    expect(clampBatchSize('100' as unknown as number)).toBe(IMPORT_BATCH_DEFAULT);
    expect(clampBatchSize(NaN)).toBe(IMPORT_BATCH_DEFAULT);
  });
  it('越界 clamp 到边界', () => {
    expect(clampBatchSize(0)).toBe(1);
    expect(clampBatchSize(-5)).toBe(1);
    expect(clampBatchSize(999999)).toBe(1000);
    expect(clampBatchSize(200.6)).toBe(201);
  });
});

describe('clampBatchSizeFor（按列数二次钳制）', () => {
  it('mssql 按列数收紧到 2100 参数上限内（200 行 × 11 列 → 190 行）', () => {
    expect(clampBatchSizeFor('mssql', 11, 200)).toBe(190);
    expect(clampBatchSizeFor('mssql', 1, 200)).toBe(200); // 单列不收紧
    expect(clampBatchSizeFor('mssql', 300, 200)).toBe(7); // 7 行 × 300 列 = 2100 恰好合规
    expect(clampBatchSizeFor('mssql', 3000, 200)).toBe(1); // 列数超过上限本身，保底 1 行
  });
  it('mysql 协议族 / postgres 用 65535 上限，普通列宽不触发', () => {
    expect(clampBatchSizeFor('mysql', 11, 1000)).toBe(1000);
    expect(clampBatchSizeFor('postgres', 66, 1000)).toBe(992);
  });
  it('sqlite 取保守 999', () => {
    expect(clampBatchSizeFor('sqlite', 1, 1000)).toBe(999);
    expect(clampBatchSizeFor('sqlite', 10, 1000)).toBe(99);
  });
  it('oracle 单行插入 / clickhouse 无硬上限，仅走基础 clamp', () => {
    expect(clampBatchSizeFor('oracle', 50, 1000)).toBe(1000);
    expect(clampBatchSizeFor('clickhouse', 50, 1000)).toBe(1000);
  });
});

describe('effectiveColumns / projectRow（忽略空 target）', () => {
  it('target 为空的映射被忽略，值按映射下标对齐', () => {
    const mappings = [
      { source: 'id', target: 'id' },
      { source: 'junk', target: '' },
      { source: 'name', target: 'name' }
    ];
    expect(effectiveColumns(mappings)).toEqual(['id', 'name']);
    expect(projectRow(mappings, ['1', 'IGNORED', 'alice'])).toEqual(['1', 'alice']);
  });
  it('缺值补 null', () => {
    const mappings = [
      { source: 'a', target: 'a' },
      { source: 'b', target: 'b' }
    ];
    expect(projectRow(mappings, ['1'])).toEqual(['1', null]);
  });
});

describe('支持导入的关系型类型全覆盖', () => {
  it('每个关系型类型都能生成非空 INSERT 且不抛错', () => {
    for (const kind of ALL_RELATIONAL) {
      const ref = importTableRef(kind, 'db', 's', 't');
      const stmts = buildImportStatements(kind, ref, ['c'], [['v']], supportsMultiRowInsert(kind));
      expect(stmts.length).toBeGreaterThan(0);
      expect(stmts[0].sql).toContain('INSERT INTO');
      expect(stmts[0].params).toEqual(['v']);
    }
  });
});
