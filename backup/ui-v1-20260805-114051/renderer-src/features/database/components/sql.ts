import type { DbKind } from '@shared/types';

/** SQL 字符串单引号转义 */
export function escapeSql(value: string): string {
  return value.replace(/'/g, "''");
}

/** 单元格值转文本（NULL → 空串；对象 → JSON） */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** 按数据库类型引用标识符（表名 / 列名） */
export function quoteIdent(kind: DbKind, name: string): string {
  return kind === 'mysql' ? `\`${name}\`` : `"${name}"`;
}

/**
 * 拼接表引用：MySQL 用 `库`.`表`；PostgreSQL 连接已指定 database，
 * 用 "schema"."表"（schema 缺省为 public），避免把数据库名误当 schema 名。
 */
export function tableRef(
  kind: DbKind,
  database: string,
  table: string,
  schema?: string
): string {
  if (kind === 'mysql') return `${quoteIdent(kind, database)}.${quoteIdent(kind, table)}`;
  return `${quoteIdent(kind, schema || 'public')}.${quoteIdent(kind, table)}`;
}

/** 单元格值序列化为 SQL 字面量（NULL / 数字 / 字符串） */
export function sqlLiteral(kind: DbKind, value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return `'${escapeSql(String(value))}'`;
}

/**
 * 按行构建 DELETE 语句。
 * 优先使用主键列定位（WHERE 主键等值，杜绝无唯一约束时误删多行）；
 * 无主键时回退整行所有字段等值。
 */
export function buildDeleteSql(
  kind: DbKind,
  database: string,
  table: string,
  fields: string[],
  row: Record<string, unknown>,
  primaryCols?: string[]
): string {
  const cols = primaryCols && primaryCols.length > 0 ? primaryCols : fields;
  const where = cols
    .map((f) => {
      const v = row[f];
      if (v === null || v === undefined) {
        return `${quoteIdent(kind, f)} IS NULL`;
      }
      return `${quoteIdent(kind, f)} = ${sqlLiteral(kind, v)}`;
    })
    .join(' AND ');
  return `DELETE FROM ${tableRef(kind, database, table)} WHERE ${where}`;
}
