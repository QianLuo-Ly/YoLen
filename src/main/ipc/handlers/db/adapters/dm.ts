import type { DbFieldInfo } from '@shared/types';
import { DM_SYSTEM_SCHEMAS } from '@shared/types';
import { quoteIdent } from '@shared/utils';
import type { ActiveConnection } from '../util';
import { BASE_ADAPTER, type DbMetaAdapter } from './base';
import { buildSimpleDdl } from './dialect';

/**
 * 达梦 DM8 适配器：单实例多模式，UI 的「库」层 = 模式（schema），与 Oracle 的
 * 「schema 即库层节点」同语义（差异在参数占位符与系统视图细节，见 connDm.ts）。
 *
 * 名称大小写：**不做 UPPER/LOWER 归一**。DM 默认把未加引号的对象名存成大写，但用户仍可
 * 创建 `"lower_case"` 这类带引号的对象；树上的名字直接来自数据字典（原样回传即可同时命中
 * 两种情形）。Oracle 适配器里那套 upper() 在这里反而会漏。
 *
 * 系统视图的可用性差异（实测 DM8，2026-12-10）：
 * - `SYSOBJECTS` / `SYSCOLUMNS` 属 SYS 内部表，**只有 DBA 能读**；普通账号报
 *   `[-5504] 没有[SYS.SYSOBJECTS]对象的查询权限`；
 * - `ALL_TABLES` / `ALL_VIEWS` / `ALL_TAB_COLUMNS` / `ALL_COL_COMMENTS` 普通账号可读（按权限过滤）；
 * - 达梦**没有** `INFORMATION_SCHEMA`（`[-2103] 无效的模式名`），别照 MySQL/PG 的习惯写。
 */

/** 取结果行的第一个字段值（DM 会把未加引号的别名转大写，按列名取值不可靠，按位取最稳） */
function firstValue(row: Record<string, unknown>): string {
  const v = Object.values(row)[0];
  return v === null || v === undefined ? '' : String(v);
}

/** 过滤系统模式后返回模式名清单 */
function visibleSchemas(rows: Record<string, unknown>[]): string[] {
  const system = new Set<string>(DM_SYSTEM_SCHEMAS);
  // SYSDBA 既是默认登录账号也是最常见的建表模式，**不过滤**（过滤掉就会「连上了却什么都看不到」）
  return rows.map(firstValue).filter((name) => name && !system.has(name.toUpperCase()));
}

/**
 * 大小写不敏感取列值：SQL 里写的别名是小写，但 DM 对未加引号的别名一律转大写返回
 * （实测 metaData 里就是 NAME / BASE_TYPE / LEN …）。按原样取会全拿到 undefined，
 * 表现为「字段列表出来了、类型和注释全是空」——这里统一兼容两种键。
 */
function pick(row: Record<string, unknown>, key: string): unknown {
  if (key in row) return row[key];
  const upper = key.toUpperCase();
  return upper in row ? row[upper] : undefined;
}

function num(row: Record<string, unknown>, key: string): number | null {
  const v = pick(row, key);
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(row: Record<string, unknown>, key: string): string {
  const v = pick(row, key);
  return v === null || v === undefined ? '' : String(v);
}

/**
 * 列类型串归一：DM 的 ALL_TAB_COLUMNS 把长度/精度/标度拆在 data_length / data_precision /
 * data_scale 三列，data_type 只是裸类型名。此处按类型补括号（实测取值见各分支注释）。
 * 导出仅供单测（不起连接）。
 */
export function dmColumnType(row: Record<string, unknown>): string {
  const base = str(row, 'base_type').toUpperCase();
  if (!base) return '';
  const len = num(row, 'len');
  const prec = num(row, 'prec');
  const scale = num(row, 'scale');
  // VARCHAR(50) / CHAR(10)：data_length 即字符长度
  if (/^(VARCHAR2?|CHARACTER VARYING|CHAR|CHARACTER|NCHAR|NVARCHAR2?)$/.test(base)) {
    return len && len > 0 ? `${base}(${len})` : base;
  }
  // DECIMAL(18,4)：前缀为精度、后缀为标度（DM 的 data_length 是存储字节数，不能用）
  if (/^(DECIMAL|NUMERIC|NUMBER)$/.test(base)) {
    if (prec === null) return base;
    return scale !== null && scale > 0 ? `${base}(${prec},${scale})` : `${base}(${prec})`;
  }
  // TIMESTAMP(6)：标度即小数秒位数
  if (base === 'TIMESTAMP' || base === 'TIME') {
    return scale !== null && scale > 0 ? `${base}(${scale})` : base;
  }
  return base;
}

const COLUMN_SQL = `SELECT c.column_name AS name,
       c.data_type AS base_type,
       c.data_length AS len,
       c.data_precision AS prec,
       c.data_scale AS scale,
       c.nullable AS nullable,
       c.data_default AS col_default,
       COALESCE(cm.comments, '') AS col_comment,
       CASE WHEN pk.column_name IS NULL THEN 0 ELSE 1 END AS is_primary,
       pk.position AS primary_order
  FROM all_tab_columns c
  LEFT JOIN all_col_comments cm
    ON cm.owner = c.owner AND cm.table_name = c.table_name AND cm.column_name = c.column_name
  LEFT JOIN (
    SELECT cc.owner, cc.table_name, cc.column_name, cc.position
      FROM all_constraints con
      JOIN all_cons_columns cc
        ON cc.owner = con.owner AND cc.constraint_name = con.constraint_name
     WHERE con.constraint_type = 'P' AND con.owner = ?
  ) pk
    ON pk.owner = c.owner AND pk.table_name = c.table_name AND pk.column_name = c.column_name
 WHERE c.owner = ? AND c.table_name = ?
 ORDER BY c.column_id`;

/** 列元数据查询（listFields 与 getDdl 兜底共用，避免两份 SQL 漂移） */
async function queryColumns(
  conn: ActiveConnection,
  owner: string,
  table: string
): Promise<Record<string, unknown>[]> {
  const res = await conn.query(COLUMN_SQL, [owner, owner, table]);
  return res.rows;
}

/**
 * 对象是否为视图。表与视图在 DM 里同属一个命名空间（不会重名），因此先判型再取 DDL 即可：
 * 对视图按 `GET_DDL('TABLE', …)` 取会直接失败，兜底拼装也会错拼成 `CREATE TABLE`。
 */
async function isView(conn: ActiveConnection, owner: string, table: string): Promise<boolean> {
  try {
    const res = await conn.query(
      'SELECT COUNT(*) AS view_count FROM all_views WHERE owner = ? AND view_name = ?',
      [owner, table]
    );
    return Number(firstValue(res.rows[0] ?? {})) > 0;
  } catch {
    // all_views 不可读（极少见）：按表处理，后续 GET_DDL 失败自会走拼装兜底
    return false;
  }
}

/** 视图定义正文（ALL_VIEWS.TEXT，与 Oracle 同族：只有查询体，不含 CREATE 前缀） */
async function queryViewText(
  conn: ActiveConnection,
  owner: string,
  table: string
): Promise<string> {
  const res = await conn.query(
    'SELECT text AS view_text FROM all_views WHERE owner = ? AND view_name = ?',
    [owner, table]
  );
  return str(res.rows[0] ?? {}, 'view_text').trim();
}

/** DBMS_METADATA 产出的 DDL 结尾不一定带分号（实测无），与 mysqlFamily 的 `SHOW CREATE` 输出对齐 */
function withSemicolon(sql: string): string {
  const trimmed = sql.trim();
  return /;\s*$/.test(trimmed) ? trimmed : `${trimmed};`;
}

/**
 * 自增列识别（尽力而为）：
 * DM 的 ALL_TAB_COLUMNS **没有** identity 标记（data_default 也是 null，无法从默认值推断），
 * 唯一可用的信号是内部表 SYSCOLUMNS.INFO2 = 1（实测：IDENTITY 列 1、普通列 0）。
 *
 * 该表只有 DBA 可读，普通账号直接 `[-5504]` —— 因此失败时**静默返回空集**，退化为
 * 「自增列按普通列展示」。代价是用户若填了自增列会撞 `[-2723]`（errors.ts 已把该错误码
 * 转成明确提示：自增列不能手动赋值）。这一层不做能力探测（没有轻量的权限判断手段）。
 */
async function queryAutoIncrementCols(
  conn: ActiveConnection,
  owner: string,
  table: string
): Promise<Set<string>> {
  try {
    const res = await conn.query(
      `SELECT c.name AS col_name
         FROM syscolumns c
        WHERE c.info2 = 1
          AND c.id = (SELECT o.id FROM sysobjects o
                       WHERE o.name = ? AND o.subtype$ = 'UTAB'
                         AND o.schid = (SELECT s.id FROM sysobjects s
                                         WHERE s.name = ? AND s.type$ = 'SCH'))`,
      [table, owner]
    );
    return new Set(res.rows.map(firstValue).filter(Boolean));
  } catch {
    // 非 DBA 账号无 SYSCOLUMNS 读权限：不识别自增列，不影响其余元数据
    return new Set();
  }
}

export const dmAdapter: DbMetaAdapter = {
  ...BASE_ADAPTER,

  async listDatabases(conn) {
    // 首选 SYSOBJECTS(type$='SCH')：唯一能看到「刚建出来、还没有任何对象的空模式」的来源。
    // CREATE SCHEMA 建的模式不会出现在 ALL_USERS（它只列用户），只存在于这里。
    try {
      const res = await conn.query("SELECT name FROM sysobjects WHERE type$ = 'SCH' ORDER BY name");
      return visibleSchemas(res.rows);
    } catch {
      // 普通账号对 SYS 内部表无查询权限（实测 [-5504]）——退到标准系统视图的并集：
      // ALL_OBJECTS 给出「有对象的模式」，ALL_USERS 补上「无对象但存在的用户模式」。
      // 两者对普通账号都可用；代价是空模式（尚无任何对象）在这一层看不见。
      const res = await conn.query(
        `SELECT owner AS name FROM all_objects
         UNION
         SELECT username AS name FROM all_users
         ORDER BY name`
      );
      return visibleSchemas(res.rows);
    }
  },

  async listTables(conn, database) {
    // 与 listFields 一致：模式缺省时回退当前登录用户（SYSDBA 等默认模式），
    // 否则 owner='' 会静默返回空列表，看起来像「这个模式没有表」
    const owner = database || conn.user || '';
    const res = await conn.query(
      `SELECT table_name AS name FROM all_tables WHERE owner = ?
       UNION ALL
       SELECT view_name AS name FROM all_views WHERE owner = ?
       ORDER BY name`,
      [owner, owner]
    );
    const items = res.rows.map(firstValue).filter(Boolean);
    // 与 mysqlFamily / postgres 同一约定：超 QUERY_ROW_LIMIT(1000) 行时透传 truncated，
    // 否则单模式上千张表时侧栏静默少显示，用户会误以为是全集
    return res.hasMore ? { items, truncated: true } : items;
  },

  async listFields(conn, database, table) {
    const owner = database || conn.user || '';
    const rows = await queryColumns(conn, owner, table);
    const autoIncCols = await queryAutoIncrementCols(conn, owner, table);
    return rows.map((r): DbFieldInfo => {
      const isPrimary = Number(pick(r, 'is_primary') ?? 0) === 1;
      const order = num(r, 'primary_order');
      const name = str(r, 'name');
      return {
        name,
        type: dmColumnType(r),
        comment: str(r, 'col_comment'),
        isPrimary,
        primaryOrder: isPrimary ? (order ?? 1) : undefined,
        isAutoIncrement: autoIncCols.has(name)
      };
    });
  },

  async getTableComment(conn, database, table) {
    const owner = database || conn.user || '';
    const res = await conn.query(
      'SELECT comments FROM all_tab_comments WHERE owner = ? AND table_name = ?',
      [owner, table]
    );
    return firstValue(res.rows[0] ?? {});
  },

  async getDdl(conn, database, table) {
    const owner = database || conn.user || '';
    // 先判型：视图必须用 'VIEW' 取 DDL，按 'TABLE' 取会失败，兜底拼装还会错拼成 CREATE TABLE
    const view = await isView(conn, owner, table);
    // 首选服务端生成的完整 DDL（含存储子句/约束，与数据库实际定义一致）
    try {
      const res = await conn.query(`SELECT DBMS_METADATA.GET_DDL(?, ?, ?) AS ddl FROM dual`, [
        view ? 'VIEW' : 'TABLE',
        table,
        owner
      ]);
      const sql = firstValue(res.rows[0] ?? {});
      if (sql.trim()) return withSemicolon(sql);
    } catch {
      // DBMS_METADATA 未安装 / 权限不足：静默回退到拼装版（拼装版信息少但一定能出）
    }
    if (view) {
      // 视图没有列拼装的意义（CREATE TABLE 的语法对视图根本不成立），改用数据字典里的查询体
      const text = await queryViewText(conn, owner, table);
      if (text) {
        return `CREATE VIEW ${quoteIdent('dm', owner)}.${quoteIdent('dm', table)} AS\n${withSemicolon(text)}`;
      }
      throw new Error('未获取到视图定义');
    }
    const rows = await queryColumns(conn, owner, table);
    // 与 mysqlFamily 的报错措辞一致：拿到空列清单时拼出来的是「CREATE TABLE ( )」，宁可报错
    if (rows.length === 0) throw new Error('未获取到建表语句');
    const columns = rows.map((r) => ({
      name: str(r, 'name'),
      type: dmColumnType(r),
      nullable: str(r, 'nullable') || 'Y',
      default: pick(r, 'col_default') == null ? null : String(pick(r, 'col_default'))
    }));
    const pkCols = new Set(
      rows.filter((r) => Number(pick(r, 'is_primary') ?? 0) === 1).map((r) => str(r, 'name'))
    );
    return buildSimpleDdl('dm', columns, owner, table, { notNullFlag: 'N', pkCols });
  },

  async createDatabase(conn, name) {
    // DM 的「库」即模式：CREATE SCHEMA 由当前用户创建并以自己为 owner（实测 DM8 可用）
    await conn.query(`CREATE SCHEMA ${quoteIdent('dm', name)}`);
  }
};
