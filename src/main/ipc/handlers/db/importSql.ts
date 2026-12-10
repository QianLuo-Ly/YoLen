import { isMysqlFamily, type DbImportColumnMapping, type DbKind } from '@shared/types';
import { quoteIdent } from '@shared/utils';

/**
 * 数据导入的方言纯函数（无 electron / 无连接依赖，vitest 直接单测）：
 * INSERT 语句与占位符生成、事务语句、标识符引用、列映射投影。
 *
 * 执行在主进程，无法直接复用渲染层的 components/sql/sql.ts，故在此重建**等价**能力
 * （标识符引用仍复用 shared/utils 的 quoteIdent 单一事实源，避免两端漂移）。
 * 值一律走参数化占位符（? / $n / @pn / :n / {pn:String}），**禁止拼接值字符串**——这是注入面。
 */

/** 每批写入行数缺省值与安全范围（handler 对入参 clamp 到该范围） */
export const IMPORT_BATCH_DEFAULT = 200;
export const IMPORT_BATCH_MIN = 1;
export const IMPORT_BATCH_MAX = 1000;

/** 把入参 batchSize clamp 到安全范围（非数值 / 越界回退缺省值） */
export function clampBatchSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return IMPORT_BATCH_DEFAULT;
  const rounded = Math.round(value);
  if (rounded < IMPORT_BATCH_MIN) return IMPORT_BATCH_MIN;
  if (rounded > IMPORT_BATCH_MAX) return IMPORT_BATCH_MAX;
  return rounded;
}

/**
 * 单条语句绑定参数上限（按 kind；null = 无已知硬上限，不钳制）。
 * mssql RPC 参数上限 2100（200 行 × 11 列的普通宽表即触发）；mysql 协议族 / postgres
 * 占位符上限 65535；SQLite 取编译期保守值 999（SQLITE_MAX_VARIABLE_NUMBER 随编译配置
 * 在 999-32766 间浮动，取下限）。oracle 单行插入（multiRow=false）天然不超；clickhouse
 * 参数无硬上限；达梦（dm）官方未公布单语句参数上限，按 batchSize 上限 1000 行控制即可，
 * 不额外钳制（钳制值一旦猜小会把宽表导入拖成龟速，猜大则等于没钳）。
 */
export function maxBoundParams(kind: DbKind): number | null {
  if (kind === 'mssql') return 2100;
  if (isMysqlFamily(kind) || kind === 'postgres') return 65535;
  if (kind === 'sqlite') return 999;
  return null;
}

/**
 * 按列数二次钳制批大小：单条多行 INSERT 的参数数 ≈ 行数 × 列数（空值不占位，此为上界），
 * 必须满足 行数 ≤ floor(参数上限 / 列数)，否则驱动直接报错导入失败。
 */
export function clampBatchSizeFor(kind: DbKind, columnCount: number, value: unknown): number {
  const base = clampBatchSize(value);
  const limit = maxBoundParams(kind);
  if (!limit) return base;
  const perColumn = Math.max(1, Math.floor(limit / Math.max(1, columnCount)));
  return Math.min(base, perColumn);
}

/** 一条待执行语句（SQL + 位置参数） */
export interface ImportSqlStatement {
  sql: string;
  params: unknown[];
}

/**
 * 表引用（与渲染层 sql.ts 的 tableRef 语义一致）：
 * MySQL 协议族 / ClickHouse `库`.`表`；SQL Server `库`.`schema`.`表`；Oracle / 达梦 `owner`.`表`；
 * PostgreSQL `"schema"."表"`；SQLite 仅表名。database 为空时退化为不带库前缀（依赖连接默认库）。
 */
export function importTableRef(
  kind: DbKind,
  database: string,
  schema: string,
  table: string
): string {
  if (isMysqlFamily(kind) || kind === 'clickhouse') {
    return database
      ? `${quoteIdent(kind, database)}.${quoteIdent(kind, table)}`
      : quoteIdent(kind, table);
  }
  if (kind === 'mssql') {
    return `${quoteIdent(kind, database)}.${quoteIdent(kind, schema || 'dbo')}.${quoteIdent(kind, table)}`;
  }
  // Oracle / 达梦：schema 即 owner，表引用 "OWNER"."表"
  if (kind === 'oracle' || kind === 'dm') {
    return database
      ? `${quoteIdent(kind, database)}.${quoteIdent(kind, table)}`
      : quoteIdent(kind, table);
  }
  if (kind === 'sqlite') return quoteIdent(kind, table);
  // PostgreSQL：连接已绑定单库，用 schema（默认 public）
  return `${quoteIdent(kind, schema || 'public')}.${quoteIdent(kind, table)}`;
}

/**
 * 第 ord 个（0 起）绑定值的占位符：
 * mysql 协议族 / SQLite / 达梦 `?`；PostgreSQL `$n`；SQL Server `@pn`（对应 connMssql 的 input('p'+i)）；
 * Oracle `:n`；ClickHouse `{pn:String}`（对应 connClickhouse 的 toQueryParams 映射）。
 */
function placeholder(kind: DbKind, ord: number): string {
  if (isMysqlFamily(kind) || kind === 'sqlite' || kind === 'dm') return '?';
  if (kind === 'postgres') return `$${ord + 1}`;
  if (kind === 'mssql') return `@p${ord}`;
  if (kind === 'oracle') return `:${ord + 1}`;
  return `{p${ord}:String}`; // clickhouse
}

/** 是否支持「多行 VALUES」单语句批量写入（Oracle 的 VALUES 只接受单行，逐行插入） */
export function supportsMultiRowInsert(kind: DbKind): boolean {
  return kind !== 'oracle';
}

/**
 * 生成一批行的 INSERT 语句：
 * - 支持多行的方言 → 单条 `INSERT ... VALUES (...),(...)`（减少往返、降低 SQLite 的写放大）；
 * - Oracle → 每行一条（`INSERT ... VALUES (:1,:2)`）。
 * 空值（null/undefined）写为 SQL 字面量 NULL，不占占位符（占位符序号只随实际绑定值递增）。
 */
export function buildImportStatements(
  kind: DbKind,
  tableRef: string,
  columns: string[],
  rows: (string | null | undefined)[][],
  multiRow: boolean
): ImportSqlStatement[] {
  if (rows.length === 0 || columns.length === 0) return [];
  const colSql = columns.map((c) => quoteIdent(kind, c)).join(', ');
  const buildOne = (batch: (string | null | undefined)[][]): ImportSqlStatement => {
    const params: unknown[] = [];
    const tuples = batch.map((row) => {
      const cells = columns.map((_, ci) => {
        const v = row[ci];
        if (v === null || v === undefined) return 'NULL';
        params.push(v);
        return placeholder(kind, params.length - 1);
      });
      return `(${cells.join(', ')})`;
    });
    return { sql: `INSERT INTO ${tableRef} (${colSql}) VALUES ${tuples.join(', ')}`, params };
  };
  return multiRow ? [buildOne(rows)] : rows.map((r) => buildOne([r]));
}

/**
 * 清空目标表语句。
 * 用 DELETE FROM（非 TRUNCATE）：MySQL 的 TRUNCATE 会隐式提交，破坏「单事务可回滚」语义——
 * 一旦后续 INSERT 失败，已清空的表无法恢复。ClickHouse 不支持 DELETE 单语句清空语义（是异步 mutation），
 * 且本就无事务，故用 TRUNCATE TABLE。
 */
export function buildDeleteAllStatement(kind: DbKind, tableRef: string): string {
  if (kind === 'clickhouse') return `TRUNCATE TABLE ${tableRef}`;
  return `DELETE FROM ${tableRef}`;
}

/** 事务控制语句（null 表示该方言无此语句） */
export interface ImportTransaction {
  begin: string | null;
  commit: string | null;
  rollback: string | null;
}

/**
 * 按方言给出事务语句：
 * - ClickHouse 无多语句事务（MergeTree 引擎）→ 全 null，改为依赖分批写入；
 * - Oracle 事务隐式开启（BEGIN 是 PL/SQL 关键字，非 SQL 语句）→ begin 为 null，仅 COMMIT/ROLLBACK；
 * - 达梦：默认 autoCommit 开启，但显式 START TRANSACTION 会开启真实事务直到 COMMIT/ROLLBACK
 *   （实测回滚生效），故与 mysql 协议族同路径——**不能**沿用 Oracle 的「begin 为 null」，
 *   那样每条语句各自提交，任一批失败时 ROLLBACK 等于空操作，truncate 模式会真丢数据。
 */
export function importTransaction(kind: DbKind): ImportTransaction {
  if (kind === 'clickhouse') return { begin: null, commit: null, rollback: null };
  if (isMysqlFamily(kind) || kind === 'dm') {
    return { begin: 'START TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' };
  }
  if (kind === 'postgres' || kind === 'sqlite') {
    return { begin: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' };
  }
  if (kind === 'mssql') {
    return { begin: 'BEGIN TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' };
  }
  // oracle
  return { begin: null, commit: 'COMMIT', rollback: 'ROLLBACK' };
}

/** 有效目标列（target 非空；顺序即 INSERT 列顺序） */
export function effectiveColumns(mappings: DbImportColumnMapping[]): string[] {
  return mappings.filter((m) => m.target.trim() !== '').map((m) => m.target);
}

/**
 * 按 mappings 投影一行的值：target 为空的映射被忽略，缺值补 null。
 * 返回数组与 effectiveColumns 一一对应（同一过滤条件，保证列值对齐）。
 */
export function projectRow(mappings: DbImportColumnMapping[], row: string[]): (string | null)[] {
  const out: (string | null)[] = [];
  mappings.forEach((m, i) => {
    if (m.target.trim() === '') return;
    const v = row[i];
    out.push(v === undefined ? null : v);
  });
  return out;
}
