import { ipcMain } from 'electron';
import { assertNever, quoteIdent } from '@shared/utils';
import {
  IpcChannels,
  DORIS_SYSTEM_DBS,
  isMysqlFamily,
  PG_SYSTEM_SCHEMAS,
  type DbCreateResult,
  type DbDdlResult,
  type DbFieldInfo,
  type DbFieldsResult,
  type DbListResult,
  type DbTableCommentResult
} from '@shared/types';
import { connections, friendlyDbError, MYSQL_SYSTEM_DBS, mssqlDdlType, pgColumnType } from './util';

/** Doris 系统库小写集合（listDatabases 过滤用；模块级复用，避免每请求重建 Set） */
const DORIS_SYS_DBS_LOWER = new Set(DORIS_SYSTEM_DBS.map((d) => d.toLowerCase()));

/**
 * 数据库元数据类 IPC 处理器：库/表/schema 列表、字段元数据、表注释、DDL、建库。
 * 连接生命周期（DB_CONNECT / DB_DISCONNECT 等）与执行类（DB_QUERY / DB_MONGO_WRITE / DB_ES_WRITE）
 * 分别在 db/index.ts 与 db/ops.ts。
 */
export function registerDbMetaHandlers(): void {
  ipcMain.handle(
    IpcChannels.DB_LIST_DATABASES,
    async (_event, id: string): Promise<DbListResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, items: [], error: '连接未建立' };
      try {
        // 非关系型（redis/mongodb/es）用类型特有实现
        if (conn.listDatabases) {
          return { ok: true, items: await conn.listDatabases() };
        }
        if (isMysqlFamily(conn.kind)) {
          const res = await conn.query('SHOW DATABASES');
          // 过滤系统库（mysql 系：information_schema/mysql/performance_schema/sys；
          // Doris 另有 __internal_schema 内部元数据库），与 pg/mssql 一致；
          // 大小写不敏感匹配（MySQL 系统库名恒为小写，防御自定义大小写变体）
          const sysDbs = conn.kind === 'doris' ? DORIS_SYS_DBS_LOWER : MYSQL_SYSTEM_DBS;
          return {
            ok: true,
            items: res.rows
              .map((r) => String(Object.values(r)[0]))
              .filter((name) => !sysDbs.has(name.toLowerCase()))
          };
        }
        if (conn.kind !== 'postgres') {
          return { ok: false, items: [], error: `暂不支持列出该类型（${conn.kind}）的数据库` };
        }
        const res = await conn.query(
          'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname'
        );
        return { ok: true, items: res.rows.map((r) => String(r['datname'])) };
      } catch (error) {
        return {
          ok: false,
          items: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_LIST_TABLES,
    async (_event, id: string, database: string): Promise<DbListResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, items: [], error: '连接未建立' };
      try {
        // ES：索引即 db 层，无二级表/集合
        if (conn.kind === 'es') return { ok: true, items: [] };
        // 非关系型（redis/mongodb）用类型特有实现；redis 大库可能返回截断标记
        if (conn.listTables) {
          const res = await conn.listTables(database);
          if (Array.isArray(res)) return { ok: true, items: res };
          return { ok: true, items: res.items, truncated: res.truncated };
        }
        if (isMysqlFamily(conn.kind)) {
          const res = await conn.query(`SHOW TABLES FROM ${quoteIdent(conn.kind, database)}`);
          return { ok: true, items: res.rows.map((r) => String(Object.values(r)[0])) };
        }
        if (conn.kind !== 'postgres') {
          return { ok: false, items: [], error: `暂不支持列出该类型（${conn.kind}）的表` };
        }
        // PG 连接绑定单一数据库（无法跨库查询）：用 current_database() 校验请求库——
        // 即使连接配置未填库名（走连接默认库），也能拦截「请求库 ≠ 连接库」的表误导
        try {
          const dbRes = await conn.query('SELECT current_database() AS db');
          const actualDb = String(dbRes.rows[0]?.['db'] ?? '');
          if (actualDb && database !== actualDb) {
            return {
              ok: false,
              items: [],
              error: `PostgreSQL 连接当前位于数据库「${actualDb}」，无法浏览「${database}」，请在连接配置中将其设为唯一选中库`
            };
          }
        } catch {
          // 校验查询失败（低权限环境）不阻断，由后续表查询自然报错
        }
        // 表 + 视图（pg_views），排除系统 schema；返回 "schema|table" 形式，前端按 schema 分组展示（兼容旧缓存数据）
        const sysSchemas = PG_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ');
        const res = await conn.query(
          `SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN (${sysSchemas})
           UNION ALL
           SELECT schemaname, viewname AS tablename FROM pg_views WHERE schemaname NOT IN (${sysSchemas})
           ORDER BY 1, 2`
        );
        return {
          ok: true,
          items: res.rows.map((r) => `${String(r['schemaname'])}|${String(r['tablename'])}`)
        };
      } catch (error) {
        return {
          ok: false,
          items: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  // schema 列表（PostgreSQL / SQL Server 专用）：独立通道，可列出「无表的空 schema」，
  // 修复旧实现复用 listDbTables 只能看到有表 schema 的局限；MySQL 等无 schema 概念返回空
  ipcMain.handle(
    IpcChannels.DB_LIST_SCHEMAS,
    async (_event, id: string, database: string): Promise<DbListResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, items: [], error: '连接未建立' };
      if (conn.kind !== 'postgres' && conn.kind !== 'mssql') {
        return { ok: true, items: [] };
      }
      try {
        if (conn.kind === 'mssql') {
          // SQL Server：连接池固定 master，用 [库].sys.schemas 三段式限定；排除内置管理 schema
          const dbRef = quoteIdent('mssql', database);
          const res = await conn.query(
            `SELECT name FROM ${dbRef}.sys.schemas
             WHERE name NOT IN ('INFORMATION_SCHEMA', 'sys', 'guest')
             ORDER BY name`
          );
          return { ok: true, items: res.rows.map((r) => String(r['name'])) };
        }
        // 与 listTables 一致的绑定库校验（连接配置未填库名时也能拦下误导）
        try {
          const dbRes = await conn.query('SELECT current_database() AS db');
          const actualDb = String(dbRes.rows[0]?.['db'] ?? '');
          if (actualDb && database !== actualDb) {
            return {
              ok: false,
              items: [],
              error: `PostgreSQL 连接当前位于数据库「${actualDb}」，无法浏览「${database}」的 schema`
            };
          }
        } catch {
          // 校验失败不阻断
        }
        // PostgreSQL：information_schema.schemata 列出全部 schema（含无表的空 schema），排除系统 schema
        const sysSchemas = PG_SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ');
        const res = await conn.query(
          `SELECT schema_name AS name FROM information_schema.schemata
           WHERE schema_name NOT IN (${sysSchemas})
           ORDER BY schema_name`
        );
        return { ok: true, items: res.rows.map((r) => String(r['name'])) };
      } catch (error) {
        return { ok: false, items: [], error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_CREATE_DATABASE,
    async (_event, id: string, name: string): Promise<DbCreateResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      const dbName = name.trim();
      if (!dbName) return { ok: false, error: '数据库名不能为空' };
      if (/[/\\:?*"<>| ]/.test(dbName)) {
        return { ok: false, error: '数据库名包含非法字符（不能含空格与 /\\:?*"<>|）' };
      }
      try {
        if (conn.createDatabase) {
          await conn.createDatabase(dbName);
        } else if (conn.kind === 'redis') {
          return { ok: false, error: 'Redis 使用内置 db 编号（0-15），无需创建数据库' };
        } else if (conn.kind === 'oracle') {
          // Oracle 的 schema 即用户，创建需要 CREATE USER 权限且语义不同，不支持
          return {
            ok: false,
            error: 'Oracle 的 schema 即数据库用户，请在数据库层面创建，不支持此处建库'
          };
        } else {
          // mysql / postgres / mssql：按类型引号风格（quoteIdent 内部按 kind 区分）
          await conn.query(`CREATE DATABASE ${quoteIdent(conn.kind, dbName)}`);
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_LIST_FIELDS,
    async (
      _event,
      id: string,
      database: string,
      table: string,
      schema?: string
    ): Promise<DbFieldsResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, fields: [], error: '连接未建立' };
      // 非关系型无字段元数据概念；SQLite 字段走下方独立分支
      if (
        conn.kind !== 'mysql' &&
        conn.kind !== 'mariadb' &&
        conn.kind !== 'doris' &&
        conn.kind !== 'postgres' &&
        conn.kind !== 'oracle' &&
        conn.kind !== 'mssql' &&
        conn.kind !== 'clickhouse' &&
        conn.kind !== 'sqlite'
      ) {
        return { ok: true, fields: [] };
      }
      try {
        let rows: Record<string, unknown>[] = [];
        if (isMysqlFamily(conn.kind)) {
          const res = await conn.query(
            `SHOW FULL COLUMNS FROM ${quoteIdent('mysql', database)}.${quoteIdent('mysql', table)}`
          );
          rows = res.rows;
          // 联合主键：查询 PRIMARY 索引的列顺序，标注每列序号
          const pkOrder = new Map<string, number>();
          try {
            const idxRes = await conn.query(
              `SHOW INDEX FROM ${quoteIdent('mysql', database)}.${quoteIdent('mysql', table)} WHERE Key_name = 'PRIMARY'`
            );
            idxRes.rows.forEach((r) => {
              const col = String(r['Column_name'] ?? '');
              const seq = Number(r['Seq_in_index'] ?? 0);
              if (col && seq > 0) pkOrder.set(col, seq);
            });
          } catch {
            // 无主键 / 查询失败时忽略序号
          }
          rows = rows.map((r) => {
            const col = String(r['Field'] ?? '');
            const isPk = String(r['Key'] ?? '') === 'PRI';
            return {
              ...r,
              __pk_order: isPk ? pkOrder.get(col) : undefined,
              // SHOW FULL COLUMNS 的 Extra 列：含 auto_increment 即自增列
              __auto_inc: String(r['Extra'] ?? '').includes('auto_increment')
            };
          });
        } else if (conn.kind === 'postgres') {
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
          rows = res.rows.map((r) => ({ ...r, type: pgColumnType(r) }));
        } else if (conn.kind === 'oracle') {
          // Oracle：ALL_TAB_COLUMNS 取列（含类型/长度/精度），ALL_COL_COMMENTS 取注释，
          // 主键用 ALL_CONSTRAINTS + ALL_CONS_COLUMNS（按列标注序号）。
          // database 参数为 owner（schema），表名大小写不敏感（Oracle 默认大写存储）。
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
          rows = res.rows;
        } else if (conn.kind === 'mssql') {
          // SQL Server：sys.columns + sys.types 取类型（含长度/精度），
          // sys.extended_properties 取列注释（MS_Description），主键用 sys.indexes。
          // 连接池固定 master：全部 sys 视图用 [database]. 三段式限定，否则查的是 master 元数据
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
          rows = res.rows;
        } else if (conn.kind === 'sqlite') {
          // SQLite：pragma_table_info 取列元数据（name / type / dflt_value / pk）
          // 安全说明：PRAGMA 不支持参数绑定（SQLite 限制），必须用字符串拼接；
          // 表名经 quoteIdent 转义双引号（内部再转义嵌套双引号），防止 SQL 注入
          const safeName = table.replace(/"/g, '""');
          const res = await conn.query(
            `SELECT name, type, COALESCE(dflt_value, '') AS dflt_value, pk FROM pragma_table_info("${safeName}") ORDER BY cid`
          );
          rows = res.rows;
        } else if (conn.kind === 'clickhouse') {
          // ClickHouse：system.columns 取列元数据（类型/注释/主键标记/默认表达式）。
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
          rows = res.rows;
        } else {
          // 穷尽性兜底：上方已覆盖全部关系型类型（类型守卫收窄），新增类型漏分支时编译期报错
          return assertNever(conn.kind, `暂不支持该类型（${conn.kind}）的字段元数据`);
        }
        const fields: DbFieldInfo[] = rows.map((r) => {
          // PG/mssql SQL 别名为 is_primary（PG 返回 boolean / mssql 返回 1-0），MySQL 用 Key=PRI 标记；
          // Doris Unique Key 模型的主键列 Key 值为 UNI（即行标识），同样视为主键，供行编辑按主键定位
          const sqlitePk = Number(r['pk'] ?? 0);
          const isPrimary =
            r['is_primary'] != null
              ? Boolean(r['is_primary'])
              : sqlitePk > 0 ||
                String(r['Key'] ?? '') === 'PRI' ||
                (conn.kind === 'doris' && String(r['Key'] ?? '') === 'UNI');
          const rawOrder =
            r['primary_order'] ??
            r['__pk_order'] ??
            // sqlitePk 仅 SQLite 有效（pragma pk 递增序号）；其余类型（doris UNI / clickhouse 等）
            // 无序号来源时回退 undefined → 下方 ?? 1 归一为 1，避免出现 0 号主键
            (conn.kind === 'sqlite' && isPrimary ? sqlitePk : undefined);
          const primaryOrder = rawOrder != null && rawOrder !== '' ? Number(rawOrder) : undefined;
          // 自增列判定：PG identity（YES）/ 序列默认值；SQL Server is_identity（bit 可能为 true/1/'1'）；MySQL Extra 含 auto_increment；
          // ClickHouse default_kind 非空（DEFAULT/MATERIALIZED/ALIAS）→ 服务器生成列，新增行无需填写
          const rawIdentity = r['is_identity'];
          // SQLite：INTEGER PRIMARY KEY（含 AUTOINCREMENT）即 rowid 别名，自动生成，新增行无需填写
          const sqliteAutoInc =
            conn.kind === 'sqlite' && sqlitePk > 0 && /integer/i.test(String(r['type'] ?? ''));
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
        return { ok: true, fields };
      } catch (error) {
        return {
          ok: false,
          fields: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_GET_TABLE_COMMENT,
    async (
      _event,
      id: string,
      database: string,
      table: string,
      schema?: string
    ): Promise<DbTableCommentResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, comment: '', error: '连接未建立' };
      // 非关系型无表注释概念；SQLite 走下方独立分支
      if (
        conn.kind !== 'mysql' &&
        conn.kind !== 'mariadb' &&
        conn.kind !== 'doris' &&
        conn.kind !== 'postgres' &&
        conn.kind !== 'oracle' &&
        conn.kind !== 'mssql' &&
        conn.kind !== 'clickhouse' &&
        conn.kind !== 'sqlite'
      ) {
        return { ok: true, comment: '' };
      }
      try {
        let comment: string;
        if (isMysqlFamily(conn.kind)) {
          const res = await conn.query(
            `SELECT TABLE_COMMENT AS comment FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
            [database, table]
          );
          comment = String(res.rows[0]?.['comment'] ?? '');
        } else if (conn.kind === 'mssql') {
          // SQL Server：表级扩展属性 MS_Description 即表注释（跨库限定，连接池固定 master）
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
          comment = String(res.rows[0]?.['comment'] ?? '');
        } else if (conn.kind === 'clickhouse') {
          // ClickHouse：system.tables.comment 即表注释
          const res = await conn.query(
            `SELECT comment FROM system.tables
             WHERE database = {p0:String} AND table = {p1:String}`,
            [database, table]
          );
          comment = String(res.rows[0]?.['comment'] ?? '');
        } else if (conn.kind === 'sqlite') {
          // SQLite 无表注释概念
          comment = '';
        } else if (conn.kind === 'oracle') {
          // Oracle：ALL_TAB_COMMENTS 即表注释（database 参数为 owner）
          const owner = (database || conn.user || '').toUpperCase();
          const res = await conn.query(
            `SELECT comments AS comment FROM all_tab_comments
             WHERE owner = :1 AND table_name = :2`,
            [owner, table.toUpperCase()]
          );
          comment = String(res.rows[0]?.['comment'] ?? '');
        } else if (conn.kind === 'postgres') {
          const res = await conn.query(
            `SELECT COALESCE(obj_description((quote_ident($1) || '.' || quote_ident($2))::regclass, ''), '') AS comment`,
            [schema || 'public', table]
          );
          comment = String(res.rows[0]?.['comment'] ?? '');
        } else {
          // 穷尽性兜底：上方已覆盖全部关系型类型，新增类型漏分支时编译期报错
          return assertNever(conn.kind, `暂不支持该类型（${conn.kind}）的表注释`);
        }
        return { ok: true, comment };
      } catch (error) {
        return { ok: false, comment: '', error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_GET_DDL,
    async (
      _event,
      id: string,
      database: string,
      table: string,
      schema?: string
    ): Promise<DbDdlResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, sql: '', error: '连接未建立' };
      // 非关系型无 DDL 概念；SQLite 走下方独立分支
      if (
        conn.kind !== 'mysql' &&
        conn.kind !== 'mariadb' &&
        conn.kind !== 'doris' &&
        conn.kind !== 'postgres' &&
        conn.kind !== 'oracle' &&
        conn.kind !== 'mssql' &&
        conn.kind !== 'clickhouse' &&
        conn.kind !== 'sqlite'
      ) {
        return { ok: true, sql: '' };
      }
      try {
        if (isMysqlFamily(conn.kind)) {
          const res = await conn.query(
            `SHOW CREATE TABLE ${quoteIdent(conn.kind, database)}.${quoteIdent(conn.kind, table)}`
          );
          const create = res.rows[0]?.['Create Table'] ?? res.rows[0]?.['Create View'];
          if (typeof create !== 'string') {
            return { ok: false, sql: '', error: '未获取到建表语句' };
          }
          return { ok: true, sql: `${create};` };
        }
        if (conn.kind === 'mssql') {
          // SQL Server：无 SHOW CREATE TABLE，用 information_schema.columns 拼简版 DDL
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
          const lines = columns.map((c) => {
            let line = `  ${quoteIdent('mssql', c.name)} ${c.type}`;
            if (c.default) line += ` DEFAULT ${c.default}`;
            if (c.nullable === 'NO') line += ' NOT NULL';
            return line;
          });
          return {
            ok: true,
            sql: `CREATE TABLE ${quoteIdent('mssql', schema || 'dbo')}.${quoteIdent('mssql', table)} (\n${lines.join(',\n')}\n);`
          };
        }
        if (conn.kind === 'clickhouse') {
          // ClickHouse 原生支持 SHOW CREATE TABLE（含引擎/分区键/默认表达式等完整建表语句）
          const res = await conn.query(
            `SHOW CREATE TABLE ${quoteIdent('clickhouse', database)}.${quoteIdent('clickhouse', table)}`
          );
          const create = res.rows[0]?.['statement'] ?? res.rows[0]?.['create_table_query'];
          if (typeof create !== 'string') {
            return { ok: false, sql: '', error: '未获取到建表语句' };
          }
          return { ok: true, sql: `${create};` };
        }
        if (conn.kind === 'sqlite') {
          // SQLite：建表语句存于 sqlite_master.sql（含索引/触发器；本查询取表本体 DDL）
          // 安全说明：同 pragma_table_info，sqlite_master 查询不支持参数绑定，用转义后的字符串拼接
          const safeName = table.replace(/"/g, '""');
          const res = await conn.query(
            `SELECT sql FROM sqlite_master WHERE type IN ('table','view') AND name = "${safeName}"`
          );
          const create = res.rows[0]?.['sql'];
          if (typeof create !== 'string') {
            return { ok: false, sql: '', error: '未获取到建表语句' };
          }
          return { ok: true, sql: `${create};` };
        }
        if (conn.kind === 'oracle') {
          // Oracle：无 SHOW CREATE TABLE，用 ALL_TAB_COLUMNS 拼简版 DDL（含主键约束）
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
          const lines = columns.map((c) => {
            let line = `  ${quoteIdent('oracle', c.name)} ${c.type}`;
            if (pkCols.has(c.name)) line += ' PRIMARY KEY';
            if (c.default) line += ` DEFAULT ${c.default}`;
            if (c.nullable === 'N') line += ' NOT NULL';
            return line;
          });
          return {
            ok: true,
            sql: `CREATE TABLE ${quoteIdent('oracle', owner)}.${quoteIdent('oracle', table)} (\n${lines.join(',\n')}\n);`
          };
        }
        if (conn.kind === 'postgres') {
          // PostgreSQL：无 SHOW CREATE TABLE，用 information_schema 拼简版 DDL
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
          // 列名走 quoteIdent（含双引号的列名也能正确生成），与 mssql 分支一致
          const lines = columns.map((c) => {
            let line = `  ${quoteIdent('postgres', c.name)} ${c.type}`;
            if (c.default) line += ` DEFAULT ${c.default}`;
            if (c.nullable === 'NO') line += ' NOT NULL';
            return line;
          });
          return {
            ok: true,
            sql: `CREATE TABLE ${quoteIdent('postgres', schema || 'public')}.${quoteIdent('postgres', table)} (\n${lines.join(',\n')}\n);`
          };
        }
        // 穷尽性兜底：上方已覆盖全部关系型类型，新增类型漏分支时编译期报错
        return assertNever(conn.kind, `暂不支持该类型（${conn.kind}）的建表语句`);
      } catch (error) {
        return {
          ok: false,
          sql: '',
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );
}
