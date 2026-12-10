import { quoteIdent } from '@shared/utils';
import { PG_SYSTEM_SCHEMAS, type DbQueryOptions } from '@shared/types';
import type { DbMetaAdapter } from './base';
import { buildSimpleDdl, normalizeFieldRows, pgColumnType } from './dialect';

/**
 * PostgreSQL 适配器。
 *
 * PG 的一条会话只能绑定一个库，但**连接层已支持跨库**（connPostgres 按目标库懒开辅助连接）。
 * 因此这里不需要再校验「请求库 == 绑定库」，只要把目标库作为 `options.database` 下发，
 * 由连接层路由即可——侧栏多选几个库、各自展开表都走同一条路径。
 */

/** 目标库查询选项（省略/空串 = 用主连接所在库） */
function dbOptions(database?: string): DbQueryOptions | undefined {
  const db = (database ?? '').trim();
  return db ? { database: db } : undefined;
}

export const postgresAdapter: DbMetaAdapter = {
  async listDatabases(conn) {
    // pg_database 是集群级的：主连接即可列出全部库
    const res = await conn.query(
      'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname'
    );
    return res.rows.map((r) => String(r['datname']));
  },

  async listTables(conn, database) {
    // 表 + 视图（pg_views），排除系统 schema；返回 "schema|table" 形式，前端按 schema 分组展示（兼容旧缓存数据）
    const sysSchemas = PG_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ');
    const res = await conn.query(
      `SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN (${sysSchemas})
       UNION ALL
       SELECT schemaname, viewname AS tablename FROM pg_views WHERE schemaname NOT IN (${sysSchemas})
       ORDER BY 1, 2`,
      undefined,
      dbOptions(database)
    );
    const items = res.rows.map((r) => `${String(r['schemaname'])}|${String(r['tablename'])}`);
    // 与 mysqlFamily 同理：超 QUERY_ROW_LIMIT(1000) 行时透传 truncated，避免侧栏静默截断
    return res.hasMore ? { items, truncated: true } : items;
  },

  async listSchemas(conn, database) {
    // information_schema.schemata 列出全部 schema（含无表的空 schema），排除系统 schema
    const sysSchemas = PG_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ');
    const res = await conn.query(
      `SELECT schema_name AS name FROM information_schema.schemata
       WHERE schema_name NOT IN (${sysSchemas})
       ORDER BY schema_name`,
      undefined,
      dbOptions(database)
    );
    return res.rows.map((r) => String(r['name']));
  },

  async listFields(conn, database, table, schema) {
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
      [schema || 'public', table],
      dbOptions(database)
    );
    // 类型列补长度/精度（varchar(20)、numeric(10,2)、text[]）
    const rows = res.rows.map((r) => ({ ...r, type: pgColumnType(r) }));
    return normalizeFieldRows(conn.kind, rows);
  },

  async getTableComment(conn, database, table, schema) {
    const res = await conn.query(
      `SELECT COALESCE(obj_description((quote_ident($1) || '.' || quote_ident($2))::regclass, ''), '') AS comment`,
      [schema || 'public', table],
      dbOptions(database)
    );
    return String(res.rows[0]?.['comment'] ?? '');
  },

  async getDdl(conn, database, table, schema) {
    const res = await conn.query(
      `SELECT column_name AS name, data_type AS type,
              character_maximum_length AS max_len,
              numeric_precision AS precision, numeric_scale AS scale,
              udt_name AS udt_name,
              is_nullable AS nullable, column_default AS default
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema || 'public', table],
      dbOptions(database)
    );
    const columns = res.rows.map((r) => ({
      name: String(r['name'] ?? ''),
      type: pgColumnType(r),
      nullable: String(r['nullable'] ?? 'YES'),
      default: r['default'] == null ? null : String(r['default'])
    }));
    return buildSimpleDdl('postgres', columns, schema ?? '', table, { defaultOwner: 'public' });
  },

  async createDatabase(conn, name) {
    // 在主连接执行即可：PG 只禁止「在自己当前所在的库上再建同名库」，新建库名不会撞上当前库
    await conn.query(`CREATE DATABASE ${quoteIdent('postgres', name)}`);
  }
};
