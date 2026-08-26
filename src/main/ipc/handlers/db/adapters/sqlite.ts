import { BASE_ADAPTER, type DbMetaAdapter } from './base';
import { normalizeFieldRows } from './dialect';

/**
 * SQLite 适配器：文件型数据库，库/表/建库均由连接对象的驱动级方法提供（pragma 系列），
 * 字段走 pragma_table_info，无表注释概念，DDL 存于 sqlite_master。
 */
export const sqliteAdapter: DbMetaAdapter = {
  ...BASE_ADAPTER,

  async listFields(conn, _database, table) {
    // pragma_table_info 取列元数据（name / type / dflt_value / pk）
    // 安全说明：PRAGMA 不支持参数绑定（SQLite 限制），必须用字符串拼接；
    // 表名经引号转义（内部双引号翻倍），防止 SQL 注入
    const safeName = table.replace(/"/g, '""');
    const res = await conn.query(
      `SELECT name, type, COALESCE(dflt_value, '') AS dflt_value, pk FROM pragma_table_info("${safeName}") ORDER BY cid`
    );
    return normalizeFieldRows(conn.kind, res.rows);
  },

  async getTableComment() {
    // SQLite 无表注释概念
    return '';
  },

  async getDdl(conn, _database, table) {
    // 建表语句存于 sqlite_master.sql（含索引/触发器；本查询取表本体 DDL）
    // 安全说明：同 pragma_table_info，sqlite_master 查询不支持参数绑定，用转义后的字符串拼接
    const safeName = table.replace(/"/g, '""');
    const res = await conn.query(
      `SELECT sql FROM sqlite_master WHERE type IN ('table','view') AND name = "${safeName}"`
    );
    const create = res.rows[0]?.['sql'];
    if (typeof create !== 'string') {
      throw new Error('未获取到建表语句');
    }
    return `${create};`;
  }
};
