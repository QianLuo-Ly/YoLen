/**
 * DDL 展示用：SQL 词法切分 + CREATE TABLE 缩进美化。
 *
 * 定位：只服务于「只读展示」（建表语句弹窗 / 建表 SQL 预览 / 高亮着色），与 SQL 编辑器
 * （CodeMirror + sqlHighlight.ts）彼此独立。美化只改空白（换行 / 缩进 / 空格），
 * 不改写任何 token 文本，因此输出等价可执行；非 CREATE TABLE 语句（索引、ALTER、视图等）
 * 不做重排，原样展示，避免自作主张改坏不认识的方言。
 *
 * 渲染入口见 ./DdlCodeView.tsx。
 */

export type SqlTokenKind =
  'ws' | 'comment' | 'string' | 'qident' | 'number' | 'keyword' | 'type' | 'word' | 'punct' | 'op';

export interface SqlToken {
  kind: SqlTokenKind;
  text: string;
}

/** 语句关键字（大写比对；不在此表的普通标识符按 word 处理） */
const SQL_KEYWORDS = new Set([
  // DDL 主干
  'CREATE',
  'OR',
  'REPLACE',
  'TABLE',
  'TEMPORARY',
  'TEMP',
  'GLOBAL',
  'LOCAL',
  'UNLOGGED',
  'EXTERNAL',
  'TRANSIENT',
  'IF',
  'NOT',
  'EXISTS',
  'NULL',
  'DEFAULT',
  'PRIMARY',
  'KEY',
  'UNIQUE',
  'CONSTRAINT',
  'FOREIGN',
  'REFERENCES',
  'CHECK',
  'INDEX',
  'ON',
  'DELETE',
  'UPDATE',
  'SET',
  'NO',
  'ACTION',
  'CASCADE',
  'RESTRICT',
  'AUTO_INCREMENT',
  'IDENTITY',
  'CLUSTER',
  'STORAGE',
  'ENGINE',
  'CHARSET',
  'COLLATE',
  'COMMENT',
  'WITH',
  'WITHOUT',
  'ENCRYPTION',
  'COMPRESSION',
  // 查询 / 表达式（默认值、INDEX、CREATE TABLE AS SELECT 等场景）
  'AS',
  'SELECT',
  'FROM',
  'WHERE',
  'VALUES',
  'AND',
  'IN',
  'IS',
  'LIKE',
  'BETWEEN',
  'ORDER',
  'GROUP',
  'BY',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'ALL',
  'ANY',
  'SOME',
  'DISTINCT',
  'ASC',
  'DESC',
  'ALTER',
  'ADD',
  'DROP',
  'COLUMN',
  'MODIFY',
  'CHANGE',
  'RENAME',
  'TO',
  'USING',
  'MATCH',
  'FULL',
  'PARTIAL',
  'SIMPLE',
  'CONTAINS',
  'TRUE',
  'FALSE',
  'CURRENT_TIMESTAMP',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'LOCALTIMESTAMP',
  'SYSDATE',
  'SYSTIMESTAMP',
  // 约束状态
  'ENABLE',
  'DISABLE',
  'VALIDATE',
  'NOVALIDATE',
  'DEFERRABLE',
  'INITIALLY',
  'DEFERRED',
  'IMMEDIATE',
  // 列属性 / 存储 / 分区
  'GENERATED',
  'ALWAYS',
  'STORED',
  'VIRTUAL',
  'ROW',
  'ROWID',
  'OF',
  'ONLY',
  'NULLS',
  'FIRST',
  'LAST',
  'PARTITION',
  'PARTITIONS',
  'SUBPARTITION',
  'TABLESPACE',
  'LOGGING',
  'NOLOGGING',
  'COMPRESS',
  'NOCOMPRESS',
  'PCTFREE',
  'INITRANS',
  'MAXTRANS',
  'BUFFER_POOL',
  'UNSIGNED',
  'ZEROFILL',
  // 序列 / 其他对象
  'START',
  'INCREMENT',
  'MINVALUE',
  'MAXVALUE',
  'CACHE',
  'CYCLE',
  'NOCACHE',
  'NOCYCLE',
  'SEQUENCE',
  'VIEW',
  'TRIGGER',
  'FUNCTION',
  'PROCEDURE',
  'OWNER',
  // 表选项
  'ROW_FORMAT',
  'KEY_BLOCK_SIZE',
  'MAX',
  'MIN',
  'AVG_ROW_LENGTH',
  'ONLINE',
  'OFFLINE',
  'VISIBLE',
  'INVISIBLE',
  'INCLUDE'
]);

/** 列类型（着色为类型色；仅对未加引号的单词做判定） */
const SQL_TYPES = new Set([
  'BIGINT',
  'INT',
  'INTEGER',
  'SMALLINT',
  'TINYINT',
  'MEDIUMINT',
  'INT2',
  'INT4',
  'INT8',
  'SMALLSERIAL',
  'SERIAL',
  'BIGSERIAL',
  'DECIMAL',
  'NUMERIC',
  'NUMBER',
  'FLOAT',
  'FLOAT4',
  'FLOAT8',
  'DOUBLE',
  'REAL',
  'MONEY',
  'SMALLMONEY',
  'CHAR',
  'NCHAR',
  'CHARACTER',
  'VARCHAR',
  'VARCHAR2',
  'NVARCHAR',
  'NVARCHAR2',
  'TEXT',
  'TINYTEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'NTEXT',
  'CLOB',
  'NCLOB',
  'BLOB',
  'TINYBLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
  'BYTEA',
  'BINARY',
  'VARBINARY',
  'RAW',
  'LONG',
  'IMAGE',
  'DATE',
  'DATETIME',
  'DATETIME2',
  'SMALLDATETIME',
  'TIME',
  'TIMESTAMP',
  'TIMESTAMPTZ',
  'TIMETZ',
  'YEAR',
  'INTERVAL',
  'BOOLEAN',
  'BOOL',
  'BIT',
  'VARBIT',
  'UUID',
  'UNIQUEIDENTIFIER',
  'JSON',
  'JSONB',
  'XML',
  'SQL_VARIANT',
  'ENUM',
  'GEOMETRY',
  'GEOGRAPHY',
  'POINT',
  'LINESTRING',
  'POLYGON',
  'MULTIPOINT',
  'MULTILINESTRING',
  'MULTIPOLYGON',
  'GEOMETRYCOLLECTION',
  'INET',
  'CIDR',
  'MACADDR',
  'VARYING',
  'PRECISION'
]);

/** CREATE 与 TABLE 之间允许出现的修饰词 */
const CREATE_MODIFIERS = new Set([
  'OR',
  'REPLACE',
  'TEMPORARY',
  'TEMP',
  'GLOBAL',
  'LOCAL',
  'UNLOGGED',
  'EXTERNAL',
  'TRANSIENT'
]);

/** 多字符运算符（先于单字符匹配；`->>` 在 `->` 之前） */
const MULTI_OPS = ['->>', '<=>', '::', '<=', '>=', '<>', '!=', '||', '&&', ':=', '->'];

const PUNCT_CHARS = new Set(['(', ')', ',', ';', '.']);

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/** 标识符首字符：ASCII 字母 / 下划线 / 非 ASCII（含中文表名、带重音的拉丁字母） */
function isWordStart(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= 'a' && ch <= 'z') ||
    ch === '_' ||
    ch === '$' ||
    ch >= '\u0080'
  );
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || isDigit(ch);
}

/**
 * SQL 词法切分（保留全部原文：ws / 注释 / 字面量都各自成 token，拼接后与输入完全相等）。
 * 方言容错：单引号 `''` 转义、双引号 `""` / 反引号双写转义、`--` 行注释与块注释；
 * `[...]` 仅在同一行内存在闭合 `]` 时视为 SQL Server 引号标识符（避免吞掉 PG 的 `int[]`）。
 * @param sql 原始 SQL 文本（可含 \r\n）
 * @returns 按出现顺序排列的 token；空串返回空数组
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const push = (kind: SqlTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (kind === 'ws' && prev?.kind === 'ws') {
      prev.text += text;
      return;
    }
    tokens.push({ kind, text });
  };

  const n = sql.length;
  let i = 0;
  while (i < n) {
    const ch = sql[i];

    if (isSpace(ch)) {
      let j = i + 1;
      while (j < n && isSpace(sql[j])) j++;
      push('ws', sql.slice(i, j));
      i = j;
      continue;
    }

    // -- 行注释（到行尾，不含换行符）
    if (ch === '-' && sql[i + 1] === '-') {
      let j = i + 2;
      while (j < n && sql[j] !== '\n' && sql[j] !== '\r') j++;
      push('comment', sql.slice(i, j));
      i = j;
      continue;
    }

    // /* 块注释 */
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      const j = end < 0 ? n : end + 2;
      push('comment', sql.slice(i, j));
      i = j;
      continue;
    }

    // 单引号字符串（'' 双写转义）
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      push('string', sql.slice(i, j));
      i = j;
      continue;
    }

    // 双引号 / 反引号标识符（"" / `` 双写转义）
    if (ch === '"' || ch === '`') {
      const q = ch;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === q) {
          if (sql[j + 1] === q) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      push('qident', sql.slice(i, j));
      i = j;
      continue;
    }

    // [SQL Server 引号标识符]：同行闭合才认（否则留给 op，如 int[]）
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1);
      const nl = sql.indexOf('\n', i + 1);
      if (end > i + 1 && (nl < 0 || nl > end)) {
        push('qident', sql.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }

    // 数字（含小数 / 科学计数法）
    if (isDigit(ch) || (ch === '.' && isDigit(sql[i + 1]))) {
      let j = i;
      while (j < n && isDigit(sql[j])) j++;
      if (sql[j] === '.') {
        j++;
        while (j < n && isDigit(sql[j])) j++;
      }
      if (
        (sql[j] === 'e' || sql[j] === 'E') &&
        (isDigit(sql[j + 1]) || ((sql[j + 1] === '+' || sql[j + 1] === '-') && isDigit(sql[j + 2])))
      ) {
        j += 2;
        while (j < n && isDigit(sql[j])) j++;
      }
      push('number', sql.slice(i, j));
      i = j;
      continue;
    }

    // 单词（关键字 / 类型 / 普通标识符）
    if (isWordStart(ch)) {
      let j = i + 1;
      while (j < n && isWordPart(sql[j])) j++;
      const word = sql.slice(i, j);
      const upper = word.toUpperCase();
      push(SQL_KEYWORDS.has(upper) ? 'keyword' : SQL_TYPES.has(upper) ? 'type' : 'word', word);
      i = j;
      continue;
    }

    // 多字符运算符
    const three = sql.slice(i, i + 3);
    const two = sql.slice(i, i + 2);
    if (MULTI_OPS.includes(three)) {
      push('op', three);
      i += 3;
      continue;
    }
    if (MULTI_OPS.includes(two)) {
      push('op', two);
      i += 2;
      continue;
    }

    if (PUNCT_CHARS.has(ch)) {
      push('punct', ch);
      i++;
      continue;
    }

    push('op', ch);
    i++;
  }
  return tokens;
}

function isKeywordToken(t: SqlToken | undefined, upper: string): boolean {
  return !!t && t.kind === 'keyword' && t.text.toUpperCase() === upper;
}

function isPunct(t: SqlToken, ch: string): boolean {
  return t.kind === 'punct' && t.text === ch;
}

const INDENT = '  ';

/**
 * 格式化一条语句的 token（不含 ws）：仅 CREATE TABLE 做结构化缩进，其余返回 null 由调用方原样输出。
 *
 * 规则：
 * - `CREATE TABLE 表名 (` 后换行，列定义每列一行、缩进 2 空格；
 * - 列表顶层逗号（括号深度 1）换行；嵌套括号（类型参数 / 函数 / 约束列集 / STORAGE 选项）内逗号后只加空格；
 * - 列列表闭合的 `)` 单独起一行（缩进 0），表选项（STORAGE / ENGINE 等）跟在 `)` 后同一行；
 * - 注释独立成行，行注释后强制换行（绝不吞掉后续语句）；
 * - 只调整空白与换行，不增删、不改写任何 token。
 */
function tryFormatCreateTable(sig: SqlToken[]): string | null {
  // ── 头部判定：CREATE [修饰词...] TABLE [IF NOT EXISTS] 表名 ... ──
  let i = 0;
  while (i < sig.length && sig[i].kind === 'comment') i++;
  if (!isKeywordToken(sig[i], 'CREATE')) return null;
  i++;
  let sawTable = false;
  for (; i < sig.length; i++) {
    const t = sig[i];
    if (t.kind === 'comment') continue;
    if (isKeywordToken(t, 'TABLE')) {
      sawTable = true;
      i++;
      break;
    }
    if (t.kind === 'keyword' && CREATE_MODIFIERS.has(t.text.toUpperCase())) continue;
    return null;
  }
  if (!sawTable) return null;

  // 表名到列列表 `(` 之间：出现 AS / WITH / USING / LIKE / SELECT / PARTITION 时
  // 语法可能不是「表名 + 列定义列表」（如 CREATE TABLE t AS SELECT、USING parquet、
  // WITH (...) 选项），放弃结构化，交给原文展示
  let listFound = false;
  for (let j = i; j < sig.length; j++) {
    const t = sig[j];
    if (t.kind === 'comment') continue;
    if (isPunct(t, '(')) {
      listFound = true;
      break;
    }
    if (isPunct(t, ';') || isPunct(t, ')')) return null;
    if (t.kind === 'keyword') {
      const u = t.text.toUpperCase();
      if (u === 'IF' || u === 'NOT' || u === 'EXISTS') continue;
      if (
        u === 'AS' ||
        u === 'WITH' ||
        u === 'USING' ||
        u === 'LIKE' ||
        u === 'SELECT' ||
        u === 'PARTITION'
      ) {
        return null;
      }
    }
  }
  if (!listFound) return null;

  // ── 排版输出 ──
  const lines: string[] = [];
  let cur = '';
  let atLineStart = true;
  let depth = 0;
  let listOpen = false;
  let listDone = false;
  let prev: SqlToken | null = null;
  let prev2: SqlToken | null = null;

  const nl = (indent: number) => {
    if (!atLineStart) lines.push(cur.replace(/[ \t]+$/, ''));
    cur = INDENT.repeat(indent);
    atLineStart = true;
  };
  const remember = (t: SqlToken) => {
    prev2 = prev;
    prev = t;
  };

  for (let k = 0; k < sig.length; k++) {
    const t = sig[k];

    if (t.kind === 'comment') {
      if (!atLineStart) nl(depth);
      const parts = t.text.split('\n');
      for (let li = 0; li < parts.length; li++) {
        if (li > 0) nl(depth);
        cur += parts[li];
        atLineStart = false;
      }
      nl(depth);
      remember(t);
      continue;
    }

    if (isPunct(t, '(')) {
      // 首个（且仅此一次）深度 0 的括号是列定义列表
      if (!listOpen && !listDone && depth === 0) {
        if (!atLineStart) cur += ' ';
        cur += '(';
        depth = 1;
        listOpen = true;
        atLineStart = false;
        nl(1);
        remember(t);
        continue;
      }
      // 普通括号：紧贴前一个 token（VARCHAR2( / IDENTITY( / STORAGE( / UNIQUE(）
      cur += '(';
      atLineStart = false;
      depth++;
      remember(t);
      continue;
    }

    if (isPunct(t, ')')) {
      const closingList = listOpen && depth === 1;
      depth = Math.max(0, depth - 1);
      if (closingList) {
        if (!atLineStart) nl(0);
        else cur = '';
        cur += ')';
        atLineStart = false;
        listOpen = false;
        listDone = true;
        remember(t);
        continue;
      }
      cur += ')';
      atLineStart = false;
      remember(t);
      continue;
    }

    if (isPunct(t, ',')) {
      cur += ',';
      atLineStart = false;
      remember(t);
      // 列列表顶层：换行；嵌套括号内：只留给下一个 token 的空格规则（", "）
      if (listOpen && depth === 1) nl(1);
      continue;
    }

    if (isPunct(t, ';')) {
      cur += ';';
      atLineStart = false;
      remember(t);
      continue;
    }

    // 普通 token：按前后关系决定是否补空格
    if (!atLineStart && mustSpace(prev, t, prev2)) cur += ' ';
    cur += t.text;
    atLineStart = false;
    remember(t);
  }

  if (!atLineStart) lines.push(cur.replace(/[ \t]+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

/** 两个相邻 token 之间是否需要空格（括号 / 逗号 / 分号走上面的专门分支，不经过这里） */
function mustSpace(prev: SqlToken | null, cur: SqlToken, prev2: SqlToken | null): boolean {
  if (!prev) return false;
  // 点号、`::` 强制类型转换紧贴两侧
  if (isPunct(cur, '.') || isPunct(prev, '.')) return false;
  if ((cur.kind === 'op' && cur.text === '::') || (prev.kind === 'op' && prev.text === '::')) {
    return false;
  }
  // 左括号后紧贴（STORAGE(ON / VARCHAR2(32 / UNIQUE("A"）
  if (isPunct(prev, '(')) return false;
  // 一元正负号与数字贴紧：DEFAULT -1 / (= -1) / (-1) / , -1，避免拆成 "- 1"
  if (
    cur.kind === 'number' &&
    prev.kind === 'op' &&
    (prev.text === '-' || prev.text === '+') &&
    (!prev2 ||
      isPunct(prev2, '(') ||
      isPunct(prev2, ',') ||
      prev2.kind === 'op' ||
      isKeywordToken(prev2, 'DEFAULT'))
  ) {
    return false;
  }
  return true;
}

function formatStatement(tokens: SqlToken[]): string {
  const sig = tokens.filter((t) => t.kind !== 'ws');
  if (sig.length === 0) return '';
  const formatted = tryFormatCreateTable(sig);
  if (formatted !== null) return formatted;
  // 非 CREATE TABLE：保留原文（仅去首尾空白）
  return tokens
    .map((t) => t.text)
    .join('')
    .trim();
}

/**
 * 注释类附属语句（COMMENT ON / sp_addextendedproperty / ClickHouse COMMENT COLUMN）：
 * 紧跟在主 DDL 后面逐行排列，不再用空行撑开高度。
 */
function isAnnotationStatement(s: string): boolean {
  return (
    /^COMMENT\s+ON\b/i.test(s) ||
    /^EXEC\s+sys\.sp_addextendedproperty\b/i.test(s) ||
    /^ALTER\s+TABLE\b[^\n]*\bCOMMENT\s+COLUMN\b/i.test(s)
  );
}

/**
 * 格式化 DDL 文本用于展示：
 * - 多条语句按顶层分号拆分，各自处理后以空行连接（注释附属语句紧跟主语句、单换行）；
 * - CREATE TABLE 系列（含 TEMPORARY / GLOBAL / IF NOT EXISTS 等修饰）自动缩进并重排换行；
 * - 其他语句原样保留；
 * - 换行统一为 \n；空输入返回空串。
 * @param sql 原始 DDL 文本
 * @returns 美化后的展示文本（只改空白，不改任何 token）
 */
export function formatDdl(sql: string): string {
  if (!sql.trim()) return '';
  const tokens = tokenizeSql(sql.replace(/\r\n?/g, '\n'));
  const groups: SqlToken[][] = [];
  let cur: SqlToken[] = [];
  for (const t of tokens) {
    cur.push(t);
    if (isPunct(t, ';')) {
      groups.push(cur);
      cur = [];
    }
  }
  if (cur.some((t) => t.kind !== 'ws')) groups.push(cur);

  let out = '';
  for (const s of groups.map(formatStatement).filter((s) => s.length > 0)) {
    if (!out) out = s;
    else out += (isAnnotationStatement(s) ? '\n' : '\n\n') + s;
  }
  return out;
}
