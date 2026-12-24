import type { DbKind } from '@shared/types';
import { isMysqlFamily } from '@shared/types';
import { quoteIdent } from '@shared/utils';
import { tokenizeSql } from './ddlFormat';
import { escapeSql, sqlLiteral, tableRef } from './sql';

export interface DdlColumnComment {
  name: string;
  comment: string;
}

export interface DdlCommentOptions {
  sql: string;
  kind: DbKind;
  database: string;
  table: string;
  schema?: string;
  fields: DdlColumnComment[];
}

/** 非列定义开头的未加引号关键字（SHOW CREATE TABLE 的约束行） */
const CONSTRAINT_STARTERS = new Set([
  'PRIMARY',
  'KEY',
  'UNIQUE',
  'INDEX',
  'CONSTRAINT',
  'FOREIGN',
  'CHECK',
  'FULLTEXT',
  'SPATIAL'
]);

/** 匹配一行开头的标识符（反引号 / 双引号 / 方括号 / 裸标识符）及其后内容 */
const COLUMN_LINE_RE =
  /^(\s*)(`(?:[^`]|``)*`|"(?:[^"]|"")*"|\[(?:[^\]]|\]\])*\]|[A-Za-z_][A-Za-z0-9_$]*)(\s+)([\s\S]*)$/;

function unquoteIdent(raw: string): string {
  if (raw.startsWith('`') && raw.endsWith('`')) return raw.slice(1, -1).replace(/``/g, '`');
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/""/g, '"');
  if (raw.startsWith('[') && raw.endsWith(']')) return raw.slice(1, -1).replace(/\]\]/g, ']');
  return raw;
}

/** 扫描一行对括号深度的净变化（跳过字符串 / 引号标识符 / 行注释） */
function scanDepth(line: string, depth: number): number {
  let d = depth;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === '-' && line[i + 1] === '-') break;
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < n) {
        if (line[i] === q) {
          if (line[i + 1] === q) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '[') {
      const close = line.indexOf(']', i + 1);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
    }
    if (ch === '(') d++;
    else if (ch === ')') d = Math.max(0, d - 1);
    i++;
  }
  return d;
}

/**
 * MySQL 协议族（MariaDB / Doris / TiDB / OceanBase）：列定义行末尾内联 `COMMENT '...'`。
 * 只处理 CREATE TABLE 括号体顶层（深度 1）的列定义行；已有 COMMENT 的列不重复追加。
 * 仅改行尾空白与追加子句，不改动已有 token。
 */
function appendInlineColumnComments(
  sql: string,
  kind: DbKind,
  fields: DdlColumnComment[]
): string {
  const byExact = new Map<string, string>();
  const byLower = new Map<string, string>();
  for (const f of fields) {
    const c = f.comment.trim();
    if (!c) continue;
    byExact.set(f.name, c);
    byLower.set(f.name.toLowerCase(), c);
  }
  if (byExact.size === 0) return sql;

  const lines = sql.replace(/\r\n?/g, '\n').split('\n');
  let depth = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const before = depth;
    depth = scanDepth(line, depth);
    if (before !== 1) continue;

    const m = COLUMN_LINE_RE.exec(line);
    if (!m) continue;
    const [, , rawIdent, , rest] = m;
    const quoted = rawIdent.startsWith('`') || rawIdent.startsWith('"') || rawIdent.startsWith('[');
    if (!quoted && CONSTRAINT_STARTERS.has(rawIdent.toUpperCase())) continue;
    const name = unquoteIdent(rawIdent);
    const comment = byExact.get(name) ?? byLower.get(name.toLowerCase());
    if (!comment) continue;
    // SHOW CREATE TABLE 已自带列注释（关键字可能出现在默认值字符串里，按 token 判定）
    if (tokenizeSql(rest).some((t) => t.kind === 'keyword' && t.text.toUpperCase() === 'COMMENT')) {
      continue;
    }
    const trailing = /^(.*?)(,\s*)$/.exec(line);
    const base = trailing ? trailing[1] : line.replace(/\s+$/, '');
    const tail = trailing ? trailing[2] : '';
    lines[idx] = `${base} COMMENT '${escapeSql(kind, comment)}'${tail}`;
  }
  return lines.join('\n');
}

/** 在已有语句末尾追加语句（确保前一条以分号结束） */
function appendStatements(sql: string, statements: string[]): string {
  if (statements.length === 0) return sql;
  const base = sql.trimEnd();
  const sep = base.endsWith(';') ? '\n' : ';\n';
  return `${base}${sep}${statements.join('\n')}`;
}

/**
 * 把字段描述按方言拼接进 DDL 文本（用于展示与复制，替代独立的字段描述面板）：
 * - MySQL 协议族：列定义行尾内联 `COMMENT '...'`；
 * - Oracle / 达梦 / PostgreSQL：语句末尾追加 `COMMENT ON COLUMN ... IS '...';`；
 * - ClickHouse：末尾追加 `ALTER TABLE ... COMMENT COLUMN ... '...';`；
 * - SQL Server：末尾追加 `EXEC sys.sp_addextendedproperty ...`（MS_Description）；
 * - SQLite 无注释语法，原样返回。
 * @param opts DDL 原文、连接类型、目标表定位信息与字段列表（空注释自动跳过）
 * @returns 拼接注释后的 DDL；无有效注释时返回原文
 */
export function appendDdlComments(opts: DdlCommentOptions): string {
  const { sql, kind, database, table, schema, fields } = opts;
  if (!sql.trim()) return sql;
  const commented = fields
    .map((f) => ({ name: f.name.trim(), comment: f.comment.trim() }))
    .filter((f) => f.name.length > 0 && f.comment.length > 0);
  if (commented.length === 0) return sql;

  if (isMysqlFamily(kind)) {
    return appendInlineColumnComments(sql, kind, commented);
  }
  if (kind === 'clickhouse') {
    const ref = tableRef(kind, database, table, schema);
    const statements = commented.map(
      (f) =>
        `ALTER TABLE ${ref} COMMENT COLUMN ${quoteIdent(kind, f.name)} '${escapeSql(kind, f.comment)}';`
    );
    return appendStatements(sql, statements);
  }
  if (kind === 'postgres' || kind === 'oracle' || kind === 'dm') {
    const ref = database ? tableRef(kind, database, table, schema) : quoteIdent(kind, table);
    const statements = commented.map(
      (f) =>
        `COMMENT ON COLUMN ${ref}.${quoteIdent(kind, f.name)} IS '${escapeSql(kind, f.comment)}';`
    );
    return appendStatements(sql, statements);
  }
  if (kind === 'mssql') {
    const schemaName = schema || 'dbo';
    const lit = (v: string) => sqlLiteral('mssql', v);
    const statements = commented.map(
      (f) =>
        `EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = ${lit(f.comment)}, ` +
        `@level0type = N'SCHEMA', @level0name = ${lit(schemaName)}, ` +
        `@level1type = N'TABLE', @level1name = ${lit(table)}, ` +
        `@level2type = N'COLUMN', @level2name = ${lit(f.name)};`
    );
    return appendStatements(sql, statements);
  }
  return sql;
}
