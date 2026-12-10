import { quoteIdent } from '@shared/utils';
import { BASE_ADAPTER, type DbMetaAdapter } from './base';
import { buildSimpleDdl, mssqlDdlType, normalizeFieldRows } from './dialect';

/**
 * SQL Server 适配器：连接池固定 master，库/表列表由连接对象的驱动级方法提供，
 * 其余系统视图查询全部用 [库]. 三段式限定，避免查成 master 元数据。
 */
export const mssqlAdapter: DbMetaAdapter = {
  ...BASE_ADAPTER,

  async listSchemas(conn, database) {
    // 连接池固定 master，用 [库].sys.schemas 三段式限定；排除内置管理 schema
    const dbRef = quoteIdent('mssql', database);
    const res = await conn.query(
      `SELECT name FROM ${dbRef}.sys.schemas
       WHERE name NOT IN ('INFORMATION_SCHEMA', 'sys', 'guest')
       ORDER BY name`
    );
    return res.rows.map((r) => String(r['name']));
  },

  async listFields(conn, database, table, schema) {
    // sys.columns + sys.types 取类型（含长度/精度），sys.extended_properties 取列注释（MS_Description），
    // 主键用 sys.indexes；连接池固定 master：全部 sys 视图用 [database]. 三段式限定
    const schemaName = schema || 'dbo';
    const dbRef = quoteIdent('mssql', database);
    const res = await conn.query(
      `SELECT c.name AS name,
              t.name +
                CASE
                  WHEN t.name IN ('char','varchar','binary','varbinary')
                    THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS VARCHAR(10)) END + ')'
                  WHEN t.name IN ('nchar','nvarchar')
                    THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS VARCHAR(10)) END + ')'
                  WHEN t.name IN ('decimal','numeric')
                    THEN '(' + CAST(c.precision AS VARCHAR(10)) + ',' + CAST(c.scale AS VARCHAR(10)) + ')'
                  WHEN t.name IN ('datetime2','datetimeoffset','time')
                    THEN '(' + CAST(c.scale AS VARCHAR(10)) + ')'
                  ELSE ''
                END AS type,
              CAST(ep.value AS NVARCHAR(MAX)) AS comment,
              CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS is_primary,
              pk.key_ordinal AS primary_order,
              c.is_identity AS is_identity
       FROM ${dbRef}.sys.schemas s
       JOIN ${dbRef}.sys.tables tb ON tb.schema_id = s.schema_id
       JOIN ${dbRef}.sys.columns c ON c.object_id = tb.object_id
       JOIN ${dbRef}.sys.types t ON c.user_type_id = t.user_type_id
       LEFT JOIN ${dbRef}.sys.extended_properties ep
         ON ep.major_id = tb.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
       LEFT JOIN (
         SELECT ic.object_id, ic.column_id, MIN(ic.key_ordinal) AS key_ordinal
         FROM ${dbRef}.sys.indexes i
         JOIN ${dbRef}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         WHERE i.is_primary_key = 1
         GROUP BY ic.object_id, ic.column_id
       ) pk ON pk.object_id = tb.object_id AND pk.column_id = c.column_id
       WHERE s.name = @p0 AND tb.name = @p1
       ORDER BY c.column_id`,
      [schemaName, table]
    );
    return normalizeFieldRows(conn.kind, res.rows);
  },

  async getTableComment(conn, database, table, schema) {
    // 表级扩展属性 MS_Description 即表注释（跨库限定，连接池固定 master）
    const dbRef = quoteIdent('mssql', database);
    const res = await conn.query(
      `SELECT CAST(ep.value AS NVARCHAR(MAX)) AS comment
       FROM ${dbRef}.sys.schemas s
       JOIN ${dbRef}.sys.tables tb ON tb.schema_id = s.schema_id
       LEFT JOIN ${dbRef}.sys.extended_properties ep
         ON ep.major_id = tb.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
       WHERE s.name = @p0 AND tb.name = @p1`,
      [schema || 'dbo', table]
    );
    return String(res.rows[0]?.['comment'] ?? '');
  },

  async getDdl(conn, database, table, schema) {
    // 无 SHOW CREATE TABLE：information_schema.columns 拼简版 DDL
    const res = await conn.query(
      `SELECT c.column_name AS name, c.data_type AS type,
              c.character_maximum_length AS max_len,
              c.numeric_precision AS precision, c.numeric_scale AS scale,
              c.datetime_precision AS dt_prec,
              c.is_nullable AS nullable, c.column_default AS [default]
       FROM ${quoteIdent('mssql', database)}.information_schema.columns c
       WHERE c.table_schema = @p0 AND c.table_name = @p1
       ORDER BY c.ordinal_position`,
      [schema || 'dbo', table]
    );
    const columns = res.rows.map((r) => ({
      name: String(r['name'] ?? ''),
      // 类型补长度/精度（varchar(20)、numeric(10,2)、datetime2(3)），与 listFields 语义对齐
      type: mssqlDdlType(r),
      nullable: String(r['nullable'] ?? 'YES'),
      default: r['default'] == null ? null : String(r['default'])
    }));
    return buildSimpleDdl('mssql', columns, schema ?? '', table, { defaultOwner: 'dbo' });
  },

  async createDatabase(conn, name) {
    await conn.query(`CREATE DATABASE ${quoteIdent('mssql', name)}`);
  }
};
