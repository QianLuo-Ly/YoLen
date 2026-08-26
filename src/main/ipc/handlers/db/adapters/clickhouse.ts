import { quoteIdent } from '@shared/utils';
import { BASE_ADAPTER, type DbMetaAdapter } from './base';
import { normalizeFieldRows } from './dialect';

/**
 * ClickHouse 适配器：库/表列表由连接对象的驱动级方法提供（system.databases/tables，含系统库过滤），
 * 字段/注释走 system 系统表，DDL 原生支持 SHOW CREATE TABLE。
 */
export const clickhouseAdapter: DbMetaAdapter = {
  ...BASE_ADAPTER,

  async listFields(conn, database, table) {
    // system.columns 取列元数据（类型/注释/主键标记/默认表达式）。
    // 默认表达式列（DEFAULT/MATERIALIZED/ALIAS）由服务器生成，新增行无需填写（视同自增列）
    const res = await conn.query(
      `SELECT name, type, comment,
              is_in_primary_key AS is_primary,
              default_kind AS default_kind
       FROM system.columns
       WHERE database = {p0:String} AND table = {p1:String}
       ORDER BY position`,
      [database, table]
    );
    return normalizeFieldRows(conn.kind, res.rows);
  },

  async getTableComment(conn, database, table) {
    // system.tables.comment 即表注释
    const res = await conn.query(
      `SELECT comment FROM system.tables
       WHERE database = {p0:String} AND table = {p1:String}`,
      [database, table]
    );
    return String(res.rows[0]?.['comment'] ?? '');
  },

  async getDdl(conn, database, table) {
    // 原生支持 SHOW CREATE TABLE（含引擎/分区键/默认表达式等完整建表语句）
    const res = await conn.query(
      `SHOW CREATE TABLE ${quoteIdent('clickhouse', database)}.${quoteIdent('clickhouse', table)}`
    );
    const create = res.rows[0]?.['statement'] ?? res.rows[0]?.['create_table_query'];
    if (typeof create !== 'string') {
      throw new Error('未获取到建表语句');
    }
    return `${create};`;
  },

  async createDatabase(conn, name) {
    await conn.query(`CREATE DATABASE ${quoteIdent('clickhouse', name)}`);
  }
};
