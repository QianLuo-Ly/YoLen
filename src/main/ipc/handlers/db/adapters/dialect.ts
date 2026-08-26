import { quoteIdent } from '@shared/utils';
import type { DbFieldInfo, DbKind } from '@shared/types';

/**
 * 关系型方言纯函数：字段类型归一 / DDL 拼接 / 字段元数据归一。
 * 全部为纯函数（无连接、无副作用），供各 adapter 复用并可用 vitest 直接单测。
 */

/**
 * PG 类型串：information_schema 的 data_type 补长度/精度与数组元素类型。
 * character varying → varchar(n)、numeric 补 (precision,scale)、数组列用 udt_name 还原元素类型。
 * 与 mssql 分支（类型 + 长度/精度拼接）语义对齐，避免 DDL/字段表头丢失类型信息。
 */
export function pgColumnType(r: Record<string, unknown>): string {
  const raw = String(r['data_type'] ?? '');
  // 数组列：data_type 恒为 ARRAY，用 udt_name（如 _text / _int4）还原为 text[] / int4[]
  if (raw === 'ARRAY' && r['udt_name']) {
    return `${String(r['udt_name']).replace(/^_/, '')}[]`;
  }
  const base = raw === 'character varying' ? 'varchar' : raw === 'character' ? 'char' : raw;
  const maxLen = r['max_len'] ?? r['character_maximum_length'];
  if (maxLen != null && maxLen !== '') return `${base}(${maxLen})`;
  const prec = r['precision'] ?? r['numeric_precision'];
  if (prec != null && prec !== '' && (base === 'numeric' || base === 'decimal')) {
    const scale = r['scale'] ?? r['numeric_scale'];
    return scale != null && scale !== '' ? `${base}(${prec},${scale})` : `${base}(${prec})`;
  }
  return base;
}

/**
 * SQL Server DDL 类型串（基于 information_schema.columns 字段）：
 * character_maximum_length（varchar/nvarchar，-1 = max）、numeric_precision/scale（decimal/numeric）、
 * datetime_precision（datetime2/datetimeoffset/time 的小数秒位数）。
 * 与 listFields 的 sys.columns CASE 语义对齐，避免 datetime2 被拼成非法语法 (7,0)。
 */
export function mssqlDdlType(r: Record<string, unknown>): string {
  const base = String(r['type'] ?? '');
  const maxLen = r['max_len'];
  if (maxLen != null && maxLen !== '') {
    return `${base}(${Number(maxLen) === -1 ? 'max' : maxLen})`;
  }
  const prec = r['precision'];
  const scale = r['scale'];
  if (prec != null && prec !== '') {
    if (base === 'decimal' || base === 'numeric') return `${base}(${prec},${scale ?? 0})`;
    // int/bigint/float 等 precision 有值但类型本身不带括号
    return base;
  }
  const dtPrec = r['dt_prec'];
  if (dtPrec != null && dtPrec !== '') {
    if (base === 'datetime2' || base === 'datetimeoffset' || base === 'time') {
      return `${base}(${dtPrec})`;
    }
  }
  return base;
}

/** DDL 拼装用的列信息（各 adapter 从驱动查询结果归一为统一形状） */
export interface DdlColumn {
  name: string;
  type: string;
  nullable: string;
  default: string | null;
}

/** PostgreSQL 简版 DDL：无 SHOW CREATE TABLE，用 information_schema 拼装（与 mssql/oracle 语义对齐） */
export function buildPgsqlDdl(columns: DdlColumn[], schema: string, table: string): string {
  const lines = columns.map((c) => {
    let line = `  ${quoteIdent('postgres', c.name)} ${c.type}`;
    if (c.default) line += ` DEFAULT ${c.default}`;
    if (c.nullable === 'NO') line += ' NOT NULL';
    return line;
  });
  return `CREATE TABLE ${quoteIdent('postgres', schema || 'public')}.${quoteIdent('postgres', table)} (\n${lines.join(',\n')}\n);`;
}

/** SQL Server 简版 DDL：同 PG，无 SHOW CREATE TABLE，用 information_schema 拼装 */
export function buildMssqlDdl(columns: DdlColumn[], schema: string, table: string): string {
  const lines = columns.map((c) => {
    let line = `  ${quoteIdent('mssql', c.name)} ${c.type}`;
    if (c.default) line += ` DEFAULT ${c.default}`;
    if (c.nullable === 'NO') line += ' NOT NULL';
    return line;
  });
  return `CREATE TABLE ${quoteIdent('mssql', schema || 'dbo')}.${quoteIdent('mssql', table)} (\n${lines.join(',\n')}\n);`;
}

/** Oracle 简版 DDL：同 PG/mssql，另将主键列内联 PRIMARY KEY（owner 即 schema） */
export function buildOracleDdl(
  columns: DdlColumn[],
  pkCols: ReadonlySet<string>,
  owner: string,
  table: string
): string {
  const lines = columns.map((c) => {
    let line = `  ${quoteIdent('oracle', c.name)} ${c.type}`;
    if (pkCols.has(c.name)) line += ' PRIMARY KEY';
    if (c.default) line += ` DEFAULT ${c.default}`;
    if (c.nullable === 'N') line += ' NOT NULL';
    return line;
  });
  return `CREATE TABLE ${quoteIdent('oracle', owner)}.${quoteIdent('oracle', table)} (\n${lines.join(',\n')}\n);`;
}

/**
 * 字段元数据归一：把各关系型 adapter 的原始行（列名/类型/主键/自增标记因类型而异）统一为 DbFieldInfo。
 * - 主键判定：PG/mssql 用 is_primary 别名；MySQL 用 Key=PRI；Doris Unique Key 模型 Key=UNI（即行标识）同样视为主键；
 * - 自增判定：PG identity/nextval、SQL Server is_identity、MySQL Extra 含 auto_increment、
 *   ClickHouse default_kind 非空（服务器生成列）、SQLite INTEGER PRIMARY KEY（rowid 别名）；
 * - 主键序号：联合主键每列递增（MySQL 用 SHOW INDEX 序号、其余用 primary_order/__pk_order/pragma pk）。
 */
export function normalizeFieldRows(kind: DbKind, rows: Record<string, unknown>[]): DbFieldInfo[] {
  return rows.map((r) => {
    const sqlitePk = Number(r['pk'] ?? 0);
    const isPrimary =
      r['is_primary'] != null
        ? Boolean(r['is_primary'])
        : sqlitePk > 0 ||
          String(r['Key'] ?? '') === 'PRI' ||
          (kind === 'doris' && String(r['Key'] ?? '') === 'UNI');
    const rawOrder =
      r['primary_order'] ??
      r['__pk_order'] ??
      // sqlitePk 仅 SQLite 有效（pragma pk 递增序号）；其余类型（doris UNI / clickhouse 等）
      // 无序号来源时回退 undefined → 下方 ?? 1 归一为 1，避免出现 0 号主键
      (kind === 'sqlite' && isPrimary ? sqlitePk : undefined);
    const primaryOrder = rawOrder != null && rawOrder !== '' ? Number(rawOrder) : undefined;
    // 自增列判定：PG identity（YES）/ 序列默认值；SQL Server is_identity（bit 可能为 true/1/'1'）；MySQL Extra 含 auto_increment；
    // ClickHouse default_kind 非空（DEFAULT/MATERIALIZED/ALIAS）→ 服务器生成列，新增行无需填写
    const rawIdentity = r['is_identity'];
    // SQLite：INTEGER PRIMARY KEY（含 AUTOINCREMENT）即 rowid 别名，自动生成，新增行无需填写
    const sqliteAutoInc =
      kind === 'sqlite' && sqlitePk > 0 && /integer/i.test(String(r['type'] ?? ''));
    const isAutoIncrement = Boolean(
      sqliteAutoInc ||
      rawIdentity === true ||
      rawIdentity === 1 ||
      rawIdentity === 'YES' ||
      rawIdentity === '1' ||
      String(r['__auto_inc'] ?? '') === 'true' ||
      (typeof r['column_default'] === 'string' && r['column_default'].includes('nextval')) ||
      (typeof r['default_kind'] === 'string' && r['default_kind'] !== '')
    );
    return {
      name: String(r['name'] ?? r['Field'] ?? ''),
      type: String(r['type'] ?? r['Type'] ?? ''),
      comment: String(r['comment'] ?? r['Comment'] ?? ''),
      isPrimary,
      primaryOrder: isPrimary ? (primaryOrder ?? 1) : undefined,
      isAutoIncrement
    };
  });
}
