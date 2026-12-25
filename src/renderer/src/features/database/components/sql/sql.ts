import { isMysqlFamily, type DbKind } from '@shared/types';

/**
 * SQL 字符串字面量转义（企业级：按数据库类型处理）。
 * - 通用（PG 等，standard_conforming_strings=on）：单引号双写（''），反斜杠是字面量不转义；
 * - MySQL / MariaDB / Doris（MySQL 协议）：'' 双写 + 反斜杠双写——反斜杠是转义符，`\` 可中和 '' 转义导致注入
 *   （如 `a\' OR 1=1 --`），必须同时把 `\` 转义为 `\\`；
 * - ClickHouse：反斜杠转义风格（与官方 @clickhouse/client 的字符串格式化一致）：
 *   `\` → `\\`、`'` → `\'`，不依赖 '' 双写语义，任意值都能安全闭合字面量。
 */
export function escapeSql(kind: DbKind, value: string): string {
  if (kind === 'clickhouse') {
    return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }
  let s = value.replace(/'/g, "''");
  if (isMysqlFamily(kind)) {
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
 * 拼接表引用：MySQL / Doris / ClickHouse 用 `库`.`表`；PostgreSQL 连接已指定 database，
 * 用 "schema"."表"（schema 缺省为 public），避免把数据库名误当 schema 名；
 * SQL Server 连接池固定 master、按需 USE 切库，用 [库].[schema].[表] 三段式
 * 不依赖当前 USE 状态（schema 缺省为 dbo）。
 */
export function tableRef(kind: DbKind, database: string, table: string, schema?: string): string {
  // MySQL 协议族 + ClickHouse：`库`.`表` 反引号引用
  if (isMysqlFamily(kind) || kind === 'clickhouse') {
    return `${quoteIdent(kind, database)}.${quoteIdent(kind, table)}`;
  }
  if (kind === 'mssql') {
    return `${quoteIdent(kind, database)}.${quoteIdent(kind, schema || 'dbo')}.${quoteIdent(kind, table)}`;
  }
  // SQLite 无库/schema 概念（固定 main），表引用仅表名
  if (kind === 'sqlite') {
    return quoteIdent(kind, table);
  }
  // Oracle / 达梦：schema 即 owner（database 参数），表引用 "OWNER"."TABLE"
  if (kind === 'oracle' || kind === 'dm') {
    return `${quoteIdent(kind, database)}.${quoteIdent(kind, table)}`;
  }
  return `${quoteIdent(kind, schema || 'public')}.${quoteIdent(kind, table)}`;
}

/** 单元格值序列化为 SQL 字面量（NULL / 数字 / 布尔 / 字符串，字符串按类型转义；mssql 加 N 前缀防 Unicode 改写） */
export function sqlLiteral(kind: DbKind, value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'boolean') {
    // NaN/Infinity 无法表示，归 NULL 避免产生非法 SQL
    return typeof value === 'number' && !Number.isFinite(value) ? 'NULL' : String(value);
  }
  // 对象/数组（如 MySQL JSON 列）：JSON.stringify 保留结构，避免落库变成 '[object Object]'
  const lit = (v: string) => `'${escapeSql(kind, v)}'`;
  const body = typeof value === 'object' ? JSON.stringify(value) : String(value);
  const quoted = lit(body);
  // SQL Server：N'...' 使 nvarchar/nchar 列按 Unicode 字面量写入，避免非 Unicode 代码页会话改写数据
  return kind === 'mssql' ? `N${quoted}` : quoted;
}

/**
 * 类型化 SQL 字面量（PostgreSQL 专用扩展）：bytea 列（读取为 0x 十六进制文本）与数组列
 * （JSON 文本/对象）按 PG 语义序列化，其余回退通用 sqlLiteral。
 * 修复两个静默数据错误：bytea 写回 '0x…' 文本导致报错/错值；数组列写回 '["a","b"]'
 * 文本被 PG 当作单元素数组。
 */
export function sqlLiteralFor(kind: DbKind, value: unknown, type?: string): string {
  if (kind !== 'postgres' || !type) return sqlLiteral(kind, value);
  const t = type.toLowerCase();
  if (t === 'bytea') {
    // 读取时 Buffer 被序列化为 0x<hex>；写回 PG bytea 十六进制文本格式 \x<hex>（空 bytea 为 '\x'）
    if (typeof value === 'string' && /^0x[0-9a-f]*$/i.test(value)) {
      return `'\\x${value.slice(2)}'`;
    }
    return sqlLiteral(kind, value);
  }
  if (t.endsWith('[]') || t.includes('array')) {
    if (Array.isArray(value)) return `'${escapeSql(kind, pgArrayLiteral(value))}'`;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return `'${escapeSql(kind, pgArrayLiteral(parsed))}'`;
        } catch {
          // 不是合法 JSON（如用户手输文本）：按普通文本处理
        }
      }
    }
  }
  return sqlLiteral(kind, value);
}

/** JSON 数组 → PG 数组字面量（元素含逗号/花括号/引号/反斜杠/空白时按 PG 规则引号包裹并转义） */
function pgArrayLiteral(arr: unknown[]): string {
  const elems = arr.map((v) => {
    if (v === null || v === undefined) return 'NULL';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (s === '' || /[{}\s,"\\]/.test(s)) {
      return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }
    return s;
  });
  return `{${elems.join(',')}}`;
}

/** 表数据分页大小（TableDataView 行切片与 buildSelectSql 缺省 limit 共用，避免两处漂移） */
export const TABLE_PAGE_SIZE = 200;

/**
 * 根据数据库类型拼接分页查询 SQL（支持排序、筛选与分页）。
 * orderByRaw 为文本 ORDER BY（优先于表头 sort）；offset/limit 供分页。
 * TableDataView 共用（首次加载 / 刷新 / 加载更多 / 复制 SQL），SQL 生成逻辑集中于此。
 */
export function buildSelectSql(
  kind: DbKind,
  database: string,
  table: string,
  schema: string,
  sort: { col: string; dir: 'ASC' | 'DESC' } | null,
  offset: number,
  where = '',
  orderByRaw = '',
  limit = TABLE_PAGE_SIZE
): string {
  const parts = [`SELECT * FROM ${tableRef(kind, database, table, schema)}`];
  const w = where.trim();
  if (w) {
    parts.push(`WHERE ${w}`);
  }
  const order = orderByRaw.trim() || (sort ? `${quoteIdent(kind, sort.col)} ${sort.dir}` : '');
  if (order) {
    parts.push(`ORDER BY ${order}`);
  }
  if (kind === 'mssql') {
    // SQL Server 无 LIMIT/OFFSET：OFFSET-FETCH 必须带 ORDER BY（无排序时用 (SELECT NULL)）
    if (!order) parts.push(`ORDER BY (SELECT NULL)`);
    parts.push(`OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);
  } else if (kind === 'oracle') {
    // Oracle 12c+：OFFSET-FETCH 不强制 ORDER BY（无排序时直接分页即可）
    parts.push(`OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);
  } else {
    parts.push(`LIMIT ${limit} OFFSET ${offset}`);
  }
  return parts.join(' ');
}

/**
 * 按行构造 WHERE 定位子句：NULL 用 IS NULL，其余等值（列集合由调用方决定：主键列或整行）。
 * buildDeleteSql 与 TableDataView 的更新/复制共用，避免三处重复实现。
 */
export function buildWhereClause(
  kind: DbKind,
  cols: string[],
  row: Record<string, unknown>
): string {
  return cols
    .map((f) => {
      const v = row[f];
      return v === null || v === undefined
        ? `${quoteIdent(kind, f)} IS NULL`
        : `${quoteIdent(kind, f)} = ${sqlLiteral(kind, v)}`;
    })
    .join(' AND ');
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
  primaryCols?: string[],
  schema?: string
): string {
  const cols = primaryCols && primaryCols.length > 0 ? primaryCols : fields;
  return `DELETE FROM ${tableRef(kind, database, table, schema)} WHERE ${buildWhereClause(kind, cols, row)}`;
}

/**
 * 按行构建 UPDATE 语句（行编辑提交与「复制 UPDATE 语句」共用）：
 * - MySQL / PostgreSQL / SQL Server：标准 UPDATE ... SET ... WHERE；
 * - ClickHouse 无 UPDATE 语句：用 ALTER TABLE ... UPDATE mutation（服务端异步重操作，
 *   主进程已设 mutations_sync=1 使其同步返回；其 written_rows 不等价受影响行数，
 *   调用方不得做「0 行受影响」判定）。
 * assignments 为已序列化的「列 = 值」片段数组（同列多值/同行多列合并进单条语句）。
 */
export function buildUpdateSql(
  kind: DbKind,
  database: string,
  table: string,
  schema: string,
  assignments: string[],
  where: string
): string {
  const sets = assignments.join(', ');
  if (kind === 'clickhouse') {
    return `ALTER TABLE ${tableRef(kind, database, table, schema)} UPDATE ${sets} WHERE ${where}`;
  }
  return `UPDATE ${tableRef(kind, database, table, schema)} SET ${sets} WHERE ${where}`;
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
        } else if (
          ch === '-' &&
          next === '-' &&
          (statement[i + 2] === undefined || /\s/.test(statement[i + 2]))
        ) {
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

const SQL_WORD_CHAR = /[A-Za-z0-9_$#]/;
type BlockDialect = 'plsql' | 'mysql' | 'sqlite' | 'mssql';

/** 词边界关键字匹配（大小写不敏感），避免把标识符后缀 / 前缀误判为关键字 */
function matchWord(sql: string, i: number, word: string): boolean {
  const end = i + word.length;
  if (sql.slice(i, end).toUpperCase() !== word) return false;
  const prev = sql[i - 1];
  const after = sql[end];
  return !(prev && SQL_WORD_CHAR.test(prev)) && !(after && SQL_WORD_CHAR.test(after));
}

function nextWord(sql: string, from: number): string {
  let i = from;
  while (i < sql.length && /\s/.test(sql[i])) i++;
  const m = /^[A-Za-z0-9_$#]+/.exec(sql.slice(i));
  return m ? m[0].toUpperCase() : '';
}

/** current 仅含空白与注释时，才允许开启块，避免误伤含 begin/create 标识符的普通 SQL */
function isOnlyBlankOrComments(text: string): boolean {
  let rest = text.trimStart();
  for (;;) {
    const before = rest;
    rest = rest.replace(/^--[^\n]*(\n|$)/, '');
    rest = rest.replace(/^\/\*[\s\S]*?\*\//, '');
    rest = rest.trimStart();
    if (rest === before) break;
  }
  return rest.length === 0;
}

/** 独占一行的控制指令（`/`、`GO`、`DELIMITER x`）：返回本行末尾下标，否则 -1 */
function standaloneLineAt(sql: string, i: number, current: string, pattern: RegExp): number {
  const lineTail = current.slice(current.lastIndexOf('\n') + 1);
  if (lineTail.trim().length > 0) return -1;
  let end = i;
  while (end < sql.length && sql[end] !== '\n') end++;
  return pattern.test(sql.slice(i, end)) ? end : -1;
}

/** from 处跳过空白后是否紧跟当前分隔符（允许 END$$ / END ; 这类写法） */
function followsDelimiter(sql: string, from: number, delimiter: string): boolean {
  let i = from;
  while (i < sql.length && /\s/.test(sql[i])) i++;
  return sql.startsWith(delimiter, i);
}

function startsBlockObject(sql: string, i: number, dialect: BlockDialect): boolean {
  const rest = sql.slice(i);
  if (dialect === 'plsql') {
    return /^CREATE\s+(OR\s+REPLACE\s+)?(EDITIONABLE\s+|NONEDITIONABLE\s+)?(PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE)\b/i.test(
      rest
    );
  }
  if (dialect === 'mysql') {
    return /^CREATE\s+(DEFINER\s*=\s*\S+\s+)?(PROCEDURE|FUNCTION|TRIGGER|EVENT)\b/i.test(rest);
  }
  if (dialect === 'sqlite') {
    return /^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(rest);
  }
  return /^CREATE\s+(OR\s+ALTER\s+)?(PROC|PROCEDURE|FUNCTION|TRIGGER)\b/i.test(rest);
}

/**
 * 按分号切分 SQL 为多条语句（引号 / 行注释 / 块注释感知；按方言识别块体与客户端指令）。
 * 表数据视图与控制台共用。
 *
 * 约束：# 行注释仅 MySQL 协议族生效（PG 的 # 是异或运算符）；dm / oracle 的 PL/SQL 块、
 * MySQL 协议族的存储过程/触发器、SQLite 触发器、MSSQL 的 CREATE PROC/FUNCTION/TRIGGER
 * 均按整体下发，块内分号不切；DELIMITER / GO / 独立一行的 `/` 是客户端指令，不发给服务端。
 * PostgreSQL 的 DO $$ ... $$ 由美元引用保护，不得当 PL/SQL 块（BEGIN; 在 PG 是事务语句）。
 * @param sql 待切分的脚本原文
 * @param kind 数据库类型（省略时保持旧的 # 注释行为）
 * @returns 可执行语句列表（普通语句不含末尾分号，块体保留其原生结尾）
 */
export function splitSqlStatements(sql: string, kind?: DbKind): string[] {
  const hashComments = kind === undefined || isMysqlFamily(kind);
  const mysql = kind !== undefined && isMysqlFamily(kind);
  const plsql = kind === 'dm' || kind === 'oracle';
  const sqlite = kind === 'sqlite';
  const mssql = kind === 'mssql';
  const dollarQuotes = kind === 'postgres' || kind === undefined;
  const stmts: string[] = [];
  let current = '';
  let state: 'code' | 'sq' | 'dq' | 'bt' | 'line' | 'block' | 'dollar' = 'code';
  let dollarTag = '';
  let delimiter = ';';
  let pending: BlockDialect | 'none' = 'none';
  let block: BlockDialect | 'none' = 'none';
  let blockDepth = 0;
  let caseDepth = 0;
  let blockTerminated = false;

  const finish = (keepDelimiter: boolean) => {
    if (keepDelimiter) current += delimiter;
    const s = current.trim();
    if (s) stmts.push(s);
    current = '';
    pending = 'none';
    block = 'none';
    blockDepth = 0;
    caseDepth = 0;
    blockTerminated = false;
  };

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    switch (state) {
      case 'code': {
        // 客户端指令不发给服务端：DELIMITER 改分隔符、GO 分批处理、/ 结束 PL/SQL 块
        if (mysql) {
          const delimEnd = standaloneLineAt(sql, i, current, /^DELIMITER\s+\S+\s*$/i);
          if (delimEnd >= 0) {
            const arg = /^DELIMITER\s+(\S+)/i.exec(sql.slice(i, delimEnd))?.[1];
            if (arg) delimiter = arg;
            i = delimEnd;
            continue;
          }
        }
        if (mssql) {
          const goEnd = standaloneLineAt(sql, i, current, /^GO(\s+\d+)?\s*$/i);
          if (goEnd >= 0) {
            if (block !== 'none' || pending !== 'none') finish(false);
            i = goEnd;
            continue;
          }
        }
        if (plsql) {
          const slashEnd = standaloneLineAt(sql, i, current, /^\/\s*$/);
          if (slashEnd >= 0) {
            if (block !== 'none') finish(false);
            i = slashEnd;
            continue;
          }
        }

        // 分隔符匹配：块内不切；PL/SQL 保留原生 END;，自定义分隔符不发给服务端
        if (sql.startsWith(delimiter, i)) {
          if (block !== 'none') {
            if (!blockTerminated) {
              current += delimiter;
              i += delimiter.length - 1;
            } else {
              finish(block === 'plsql' && delimiter === ';');
              i += delimiter.length - 1;
            }
          } else if (pending === 'plsql') {
            // DECLARE 声明段的分号属于块本身
            current += delimiter;
            i += delimiter.length - 1;
          } else {
            finish(false);
            i += delimiter.length - 1;
          }
          continue;
        }

        const isBegin = ch === 'B' && matchWord(sql, i, 'BEGIN');
        // 只在语句开头开启块；先 pending 等 BEGIN，避免把事务 BEGIN 当块
        if (pending === 'none' && block === 'none' && isOnlyBlankOrComments(current)) {
          const dialect: BlockDialect | 'none' = plsql
            ? 'plsql'
            : mysql
              ? 'mysql'
              : sqlite
                ? 'sqlite'
                : mssql
                  ? 'mssql'
                  : 'none';
          if (
            dialect !== 'none' &&
            ((dialect === 'plsql' &&
              (isBegin ||
                (ch === 'D' && matchWord(sql, i, 'DECLARE')) ||
                (ch === 'C' && startsBlockObject(sql, i, 'plsql')))) ||
              (ch === 'C' && startsBlockObject(sql, i, dialect)))
          ) {
            pending = dialect;
          }
        }
        if (pending !== 'none' && isBegin) {
          block = pending;
          pending = 'none';
          blockDepth = 1;
          caseDepth = 0;
          blockTerminated = false;
        } else if (block !== 'none' && !blockTerminated) {
          // `END$$` 这类自定义分隔符以 $ 开头时，matchWord 会因 $ 属于标识符字符而拒绝，单独放行
          const isEnd =
            ch === 'E' &&
            (matchWord(sql, i, 'END') ||
              (sql.slice(i, i + 3).toUpperCase() === 'END' &&
                !(sql[i - 1] && SQL_WORD_CHAR.test(sql[i - 1])) &&
                sql.startsWith(delimiter, i + 3)));
          if (isBegin) blockDepth++;
          else if (isEnd && !['IF', 'LOOP', 'CASE'].includes(nextWord(sql, i + 3))) {
            if (block === 'sqlite' && caseDepth > 0) caseDepth--;
            else {
              blockDepth--;
              // MSSQL 过程体常以 END 后直接 GO 结尾，没有分号
              if (blockDepth <= 0) {
                blockTerminated = block === 'mssql' || followsDelimiter(sql, i + 3, delimiter);
              }
            }
          } else if (block === 'sqlite' && ch === 'C' && matchWord(sql, i, 'CASE')) {
            caseDepth++;
          }
        }

        if (ch === "'") {
          state = 'sq';
          current += ch;
        } else if (ch === '"') {
          state = 'dq';
          current += ch;
        } else if (ch === '`') {
          state = 'bt';
          current += ch;
        } else if (ch === '$' && dollarQuotes) {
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
        } else if (ch === '#' && hashComments) {
          state = 'line';
          current += ch;
        } else if (ch === '/' && next === '*') {
          state = 'block';
          current += '/*';
          i++;
        } else {
          current += ch;
        }
        break;
      }
      case 'dollar':
        current += ch;
        if (ch === '$' && sql.startsWith(dollarTag, i - dollarTag.length + 1)) {
          // i 此时闭合标记的末字符，循环还会 i++：留 1 给标记后的首字符（常见是分号，不能被吞）
          i += dollarTag.length - 2;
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
