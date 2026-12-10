import { BASE_ADAPTER, type DbMetaAdapter } from './base';
import { buildSimpleDdl, normalizeFieldRows } from './dialect';

/**
 * Oracle 适配器：schema 即用户（database 参数为 owner，表名大小写不敏感，默认大写存储），
 * 库/表列表由连接对象的驱动级方法提供（ALL_USERS / 按 owner 过滤），字段/注释/DDL 走 ALL_* 系统视图。
 */
export const oracleAdapter: DbMetaAdapter = {
  ...BASE_ADAPTER,

  async listFields(conn, database, table) {
    // ALL_TAB_COLUMNS 取列（含类型/长度/精度），ALL_COL_COMMENTS 取注释，
    // 主键用 ALL_CONSTRAINTS + ALL_CONS_COLUMNS（按列标注序号）
    const owner = (database || conn.user || '').toUpperCase();
    const res = await conn.query(
      `SELECT c.column_name AS name,
              c.data_type ||
                CASE
                  WHEN c.data_type IN ('VARCHAR2','CHAR','NVARCHAR2','NCHAR','RAW')
                    THEN '(' || c.char_length || ')'
                  WHEN c.data_type IN ('NUMBER') AND c.data_precision IS NOT NULL
                    THEN '(' || c.data_precision ||
                         CASE WHEN c.data_scale IS NOT NULL THEN ',' || c.data_scale ELSE '' END || ')'
                  ELSE ''
                END AS type,
              COALESCE(cm.comments, '') AS comment,
              CASE WHEN pk.column_name IS NOT NULL THEN 1 ELSE 0 END AS is_primary,
              pk.position AS primary_order,
              -- Oracle 12c+ IDENTITY 列：服务端自动生成，新增行无需填写
              CASE WHEN c.identity_column = 'YES' THEN 1 ELSE 0 END AS is_identity
       FROM all_tab_columns c
       LEFT JOIN all_col_comments cm
         ON cm.owner = c.owner AND cm.table_name = c.table_name AND cm.column_name = c.column_name
       LEFT JOIN (
         SELECT cc.owner, cc.table_name, cc.column_name, cc.position
         FROM all_constraints con
         JOIN all_cons_columns cc
           ON cc.owner = con.owner AND cc.constraint_name = con.constraint_name
         WHERE con.constraint_type = 'P' AND con.owner = :1
       ) pk
         ON pk.owner = c.owner AND pk.table_name = c.table_name AND pk.column_name = c.column_name
       WHERE c.owner = :1 AND c.table_name = :2
       ORDER BY c.column_id`,
      [owner, table.toUpperCase()]
    );
    return normalizeFieldRows(conn.kind, res.rows);
  },

  async getTableComment(conn, database, table) {
    const owner = (database || conn.user || '').toUpperCase();
    const res = await conn.query(
      `SELECT comments AS comment FROM all_tab_comments
       WHERE owner = :1 AND table_name = :2`,
      [owner, table.toUpperCase()]
    );
    return String(res.rows[0]?.['comment'] ?? '');
  },

  async getDdl(conn, database, table) {
    // 无 SHOW CREATE TABLE：ALL_TAB_COLUMNS 拼简版 DDL（含主键约束）
    const owner = (database || conn.user || '').toUpperCase();
    const res = await conn.query(
      `SELECT c.column_name AS name,
              c.data_type ||
                CASE
                  WHEN c.data_type IN ('VARCHAR2','CHAR','NVARCHAR2','NCHAR','RAW')
                    THEN '(' || c.char_length || ')'
                  WHEN c.data_type IN ('NUMBER') AND c.data_precision IS NOT NULL
                    THEN '(' || c.data_precision ||
                         CASE WHEN c.data_scale IS NOT NULL THEN ',' || c.data_scale ELSE '' END || ')'
                  ELSE ''
                END AS type,
              c.nullable AS nullable,
              c.data_default AS default
       FROM all_tab_columns c
       WHERE c.owner = :1 AND c.table_name = :2
       ORDER BY c.column_id`,
      [owner, table.toUpperCase()]
    );
    const columns = res.rows.map((r) => ({
      name: String(r['name'] ?? ''),
      type: String(r['type'] ?? ''),
      nullable: String(r['nullable'] ?? 'Y'),
      default: r['default'] == null ? null : String(r['default'])
    }));
    // 主键列集合（ALL_CONSTRAINTS + ALL_CONS_COLUMNS）
    const pkRes = await conn.query(
      `SELECT cc.column_name AS name
       FROM all_constraints con
       JOIN all_cons_columns cc
         ON cc.owner = con.owner AND cc.constraint_name = con.constraint_name
       WHERE con.constraint_type = 'P' AND con.owner = :1 AND con.table_name = :2
       ORDER BY cc.position`,
      [owner, table.toUpperCase()]
    );
    const pkCols = new Set(pkRes.rows.map((r) => String(r['name'] ?? '')));
    return buildSimpleDdl('oracle', columns, owner, table, { notNullFlag: 'N', pkCols });
  },

  async createDatabase() {
    // Oracle 的 schema 即用户，创建需要 CREATE USER 权限且语义不同，不支持
    throw new Error('Oracle 的 schema 即数据库用户，请在数据库层面创建，不支持此处建库');
  }
};
