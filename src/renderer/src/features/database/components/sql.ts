import type { DbKind } from '@shared/types';

/**
 * SQL 字符串字面量转义（企业级：按数据库类型处理）。
 * - 通用：单引号双写（''）
 * - MySQL：反斜杠是转义符，`\` 可中和 '' 转义导致注入（如 `a\' OR 1=1 --`），
 *   必须同时把 `\` 转义为 `\\`；PostgreSQL（standard_conforming_strings=on）
 *   反斜杠是字面量，不能转义（否则值会被改写）。
 */
export function escapeSql(kind: DbKind, value: string): string {
  let s = value.replace(/'/g, "''");
  if (kind === 'mysql') {
    s = s.replace(/\\/g, '\\\\');
  }
  return s;
}

/** 单元格值转文本（NULL → 空串；对象 → JSON） */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

import { quoteIdent } from '@shared/utils';

// 供本模块组件从 './sql' 统一引用标识符转义
export { quoteIdent } from '@shared/utils';

/**
 * 拼接表引用：MySQL 用 `库`.`表`；PostgreSQL 连接已指定 database，
 * 用 "schema"."表"（schema 缺省为 public），避免把数据库名误当 schema 名；
 * SQL Server 连接池固定 master、按需 USE 切库，用 [库].[schema].[表] 三段式
 * 不依赖当前 USE 状态（schema 缺省为 dbo）。
 */
export function tableRef(kind: DbKind, database: string, table: string, schema?: string): string {
  if (kind === 'mysql') return `${quoteIdent(kind, database)}.${quoteIdent(kind, table)}`;
  if (kind === 'mssql') {
    return `${quoteIdent(kind, database)}.${quoteIdent(kind, schema || 'dbo')}.${quoteIdent(kind, table)}`;
  }
  return `${quoteIdent(kind, schema || 'public')}.${quoteIdent(kind, table)}`;
}

/** 单元格值序列化为 SQL 字面量（NULL / 数字 / 布尔 / 字符串，字符串按类型转义） */
export function sqlLiteral(kind: DbKind, value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'boolean') {
    // NaN/Infinity 无法表示，归 NULL 避免产生非法 SQL
    return typeof value === 'number' && !Number.isFinite(value) ? 'NULL' : String(value);
  }
  return `'${escapeSql(kind, String(value))}'`;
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

/**
 * 提取 SQL 语句中引用的表名（FROM / JOIN / INTO / UPDATE / TABLE 后跟的标识符）。
 * 字符串字面量与注释会先被剔除，避免误匹配；反引号 / 双引号标识符保留以便还原。
 * 函数调用（如 FROM unnest(...)）与子查询（FROM (SELECT ...)）不算表引用。
 */
export interface TableRefHit {
  /** 原始引用文本（含库/schema 前缀、引号），用于错误提示 */
  raw: string;
  /** 去引号后的规范化引用（如 db.table / schema.table / table），用于匹配校验 */
  normalized: string;
}

export function extractTableRefs(statement: string): TableRefHit[] {
  // 剔除单引号字符串与注释（保留反引号/双引号标识符与其余字符原样）
  let cleaned = '';
  let state: 'code' | 'sq' | 'line' | 'block' = 'code';
  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i];
    const next = statement[i + 1];
    switch (state) {
      case 'code':
        if (ch === "'") {
          state = 'sq';
          cleaned += ' ';
        } else if (ch === '-' && next === '-' && (statement[i + 2] === undefined || /\s/.test(statement[i + 2]))) {
          state = 'line';
          cleaned += '  ';
          i++;
        } else if (ch === '/' && next === '*') {
          state = 'block';
          cleaned += '  ';
          i++;
        } else {
          cleaned += ch;
        }
        break;
      case 'sq':
        cleaned += ' ';
        if (ch === '\\') {
          cleaned += ' ';
          i++;
        } else if (ch === "'") {
          state = 'code';
        }
        break;
      case 'line':
        cleaned += ch === '\n' ? '\n' : ' ';
        if (ch === '\n') state = 'code';
        break;
      case 'block':
        cleaned += ' ';
        if (ch === '*' && next === '/') {
          cleaned += ' ';
          i++;
          state = 'code';
        }
        break;
    }
  }

  const hits: TableRefHit[] = [];
  const re = /\b(from|join|into|update|table)\s+(?!\()([^\s,;()]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const raw = m[2];
    // 函数调用（FROM unnest(...) 等）不算表引用
    if (cleaned[m.index + m[0].length] === '(') continue;
    const normalized = raw.replace(/[`"[\]]/g, '').replace(/'/g, '');
    // 纯符号 token（如关键字作列名时误匹配的 `=`）不是表引用
    if (!normalized || !/[A-Za-z0-9_$]/.test(normalized)) continue;
    hits.push({ raw, normalized });
  }
  return hits;
}

/**
 * 按分号切分 SQL 为多条语句（引号 / 行注释 / 块注释感知，避免误切字符串与注释内的分号）。
 * 表数据视图与控制台共用。
 */
export function splitSqlStatements(sql: string): string[] {
  const stmts: string[] = [];
  let current = '';
  let state: 'code' | 'sq' | 'dq' | 'bt' | 'line' | 'block' | 'dollar' = 'code';
  let dollarTag = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    switch (state) {
      case 'code':
        if (ch === "'") {
          state = 'sq';
          current += ch;
        } else if (ch === '"') {
          state = 'dq';
          current += ch;
        } else if (ch === '`') {
          state = 'bt';
          current += ch;
        } else if (ch === '$') {
          // PostgreSQL 美元引用 $tag$ ... $tag$（函数体等，避免误切内部引号/分号）
          const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
          if (m) {
            state = 'dollar';
            dollarTag = m[0];
            current += m[0];
            i += m[0].length - 1;
          } else {
            current += ch;
          }
        } else if (
          ch === '-' &&
          next === '-' &&
          (sql[i + 2] === undefined || /\s/.test(sql[i + 2]))
        ) {
          // 行注释：-- 后须跟空白/行尾（MySQL 规则；也兼容 PG 常见写法）
          state = 'line';
          current += '--';
          i++;
        } else if (ch === '#') {
          state = 'line';
          current += ch;
        } else if (ch === '/' && next === '*') {
          state = 'block';
          current += '/*';
          i++;
        } else if (ch === ';') {
          const s = current.trim();
          if (s) stmts.push(s);
          current = '';
        } else {
          current += ch;
        }
        break;
      case 'dollar':
        current += ch;
        if (ch === '$' && sql.startsWith(dollarTag, i - dollarTag.length + 1)) {
          i += dollarTag.length - 1;
          state = 'code';
        }
        break;
      case 'sq':
        current += ch;
        if (ch === '\\') {
          current += next ?? '';
          i++;
        } else if (ch === "'") {
          state = 'code';
        }
        break;
      case 'dq':
        current += ch;
        if (ch === '"') state = 'code';
        break;
      case 'bt':
        current += ch;
        if (ch === '`') state = 'code';
        break;
      case 'line':
        current += ch;
        if (ch === '\n') state = 'code';
        break;
      case 'block':
        current += ch;
        if (ch === '*' && next === '/') {
          current += '/';
          i++;
          state = 'code';
        }
        break;
    }
  }
  const tail = current.trim();
  if (tail) stmts.push(tail);
  return stmts;
}
