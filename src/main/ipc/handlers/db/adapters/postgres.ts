import { quoteIdent } from '@shared/utils';
import { PG_SYSTEM_SCHEMAS } from '@shared/types';
import type { ActiveConnection } from '../util';
import type { DbMetaAdapter } from './base';
import { buildPgsqlDdl, normalizeFieldRows, pgColumnType } from './dialect';

/**
 * PostgreSQL 适配器：连接固定单一数据库（databases[0]），listTables/schema 查询据此校验
 * 请求库，避免「请求库 ≠ 连接库」的表误导；schema 层级完整（树按 schema 分组）。
 */

/** 查询连接实际绑定库；查询失败（低权限环境）返回 null，由后续表查询自然报错 */
async function currentDatabaseOf(conn: ActiveConnection): Promise<string | null> {
  try {
    const res = await conn.query('SELECT current_database() AS db');
    return String(res.rows[0]?.['db'] ?? '') || null;
  } catch {
    return null;
  }
}

/** PG 连接绑定单库校验：请求库与连接实际库不一致时抛出 */
async function assertBoundDatabase(
  conn: ActiveConnection,
  database: string,
  message: (actualDb: string) => string
): Promise<void> {
  const actualDb = await currentDatabaseOf(conn);
  if (actualDb && database !== actualDb) {
    throw new Error(message(actualDb));
  }
}

export const postgresAdapter: DbMetaAdapter = {
  async listDatabases(conn) {
    const res = await conn.query(
      'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname'
    );
    return res.rows.map((r) => String(r['datname']));
  },

  async listTables(conn, database) {
    await assertBoundDatabase(
      conn,
      database,
      (actualDb) =>
        `PostgreSQL 连接当前位于数据库「${actualDb}」，无法浏览「${database}」，请在连接配置中将其设为唯一选中库`
    );
    // 表 + 视图（pg_views），排除系统 schema；返回 "schema|table" 形式，前端按 schema 分组展示（兼容旧缓存数据）
    const sysSchemas = PG_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ');
    const res = await conn.query(
      `SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN (${sysSchemas})
       UNION ALL
       SELECT schemaname, viewname AS tablename FROM pg_views WHERE schemaname NOT IN (${sysSchemas})
       ORDER BY 1, 2`
    );
    const items = res.rows.map((r) => `${String(r['schemaname'])}|${String(r['tablename'])}`);
    // 与 mysqlFamily 同理：超 QUERY_ROW_LIMIT(1000) 行时透传 truncated，避免侧栏静默截断
    return res.hasMore ? { items, truncated: true } : items;
  },

  async listSchemas(conn, database) {
    await assertBoundDatabase(
      conn,
      database,
      (actualDb) => `PostgreSQL 连接当前位于数据库「${actualDb}」，无法浏览「${database}」的 schema`
    );
    // information_schema.schemata 列出全部 schema（含无表的空 schema），排除系统 schema
    const sysSchemas = PG_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ');
    const res = await conn.query(
      `SELECT schema_name AS name FROM information_schema.schemata
       WHERE schema_name NOT IN (${sysSchemas})
       ORDER BY schema_name`
    );
    return res.rows.map((r) => String(r['name']));
  },

  async listFields(conn, _database, table, schema) {
    const res = await conn.query(
      `SELECT c.column_name AS name, c.data_type AS type,
              c.character_maximum_length AS max_len,
              c.numeric_precision AS precision, c.numeric_scale AS scale,
              c.udt_name AS udt_name,
              COALESCE(col_description(
                (quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))::regclass,
                c.ordinal_position), '') AS comment,
              (kcu.column_name IS NOT NULL) AS is_primary,
              kcu.ordinal_position AS primary_order,
              c.is_identity AS is_identity,
              c.column_default AS column_default
       FROM information_schema.columns c
       LEFT JOIN information_schema.table_constraints tc
         ON tc.constraint_type = 'PRIMARY KEY'
        AND tc.table_schema = c.table_schema
        AND tc.table_name = c.table_name
       LEFT JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name
        AND kcu.table_schema = tc.table_schema
        AND kcu.table_name = tc.table_name
        AND kcu.column_name = c.column_name
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      [schema || 'public', table]
    );
    // 类型列补长度/精度（varchar(20)、numeric(10,2)、text[]）
    const rows = res.rows.map((r) => ({ ...r, type: pgColumnType(r) }));
    return normalizeFieldRows(conn.kind, rows);
  },

  async getTableComment(conn, _database, table, schema) {
    const res = await conn.query(
      `SELECT COALESCE(obj_description((quote_ident($1) || '.' || quote_ident($2))::regclass, ''), '') AS comment`,
      [schema || 'public', table]
    );
    return String(res.rows[0]?.['comment'] ?? '');
  },

  async getDdl(conn, _database, table, schema) {
    const res = await conn.query(
      `SELECT column_name AS name, data_type AS type,
              character_maximum_length AS max_len,
              numeric_precision AS precision, numeric_scale AS scale,
              udt_name AS udt_name,
              is_nullable AS nullable, column_default AS default
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema || 'public', table]
    );
    const columns = res.rows.map((r) => ({
      name: String(r['name'] ?? ''),
      type: pgColumnType(r),
      nullable: String(r['nullable'] ?? 'YES'),
      default: r['default'] == null ? null : String(r['default'])
    }));
    return buildPgsqlDdl(columns, schema || 'public', table);
  },

  async createDatabase(conn, name) {
    await conn.query(`CREATE DATABASE ${quoteIdent('postgres', name)}`);
  }
};
