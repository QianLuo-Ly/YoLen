import { app, ipcMain, safeStorage } from 'electron';
import { ENC_PREFIX, messageOf, quoteIdent } from '@shared/utils';
import { isTrustedSender } from '../../trust';
import { DB_DRIVERS } from '../../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../../drivers/install';
import { clearDriverCache } from '../../../drivers/loader';
import {
  IpcChannels,
  SettingKeys,
  type DbConnectionConfig,
  type DbConnectResult,
  type DbCreateResult,
  type DbDdlResult,
  type DbFieldInfo,
  type DbFieldsResult,
  type DbKind,
  type DbListResult,
  PG_SYSTEM_SCHEMAS,
  type DbQueryOptions,
  type DbQueryResult,
  type DbTableCommentResult,
  type EsWriteResult,
  type MongoWriteOp,
  type MongoWriteResult
} from '@shared/types';
import {
  connecting,
  connections,
  disconnect,
  friendlyDbError,
  MYSQL_SYSTEM_DBS,
  mssqlDdlType,
  pgColumnType
} from './util';
import { createConnection } from './conn';

const DECRYPT_ALLOWED_KEYS = new Set([
  'yolen.api.requests',
  'yolen.api.history',
  'yolen.api.environments',
  'yolen.api.env',
  SettingKeys.PROXY_PASSWORD
]);

/** 数据库 IPC 处理器：驱动下载 / 驱动列表 / 测试 / 连接 / 断开 / 查询 */
export function registerDatabaseHandlers(): void {
  ipcMain.handle(IpcChannels.DB_ENSURE_DRIVER, async (_event, kind: DbKind) => {
    // 白名单校验：未知 kind 直接拒绝，避免 ensureDriver(undefined) 抛 TypeError
    if (!(kind in DB_DRIVERS)) return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
    const res = await ensureDriver(DB_DRIVERS[kind]);
    // 重新下载后使已缓存的旧驱动模块失效（升级后加载新版本）
    if (res.ok) clearDriverCache();
    return res;
  });

  ipcMain.handle(IpcChannels.DB_LIST_DRIVERS, (): DbKind[] => {
    return (Object.keys(DB_DRIVERS) as DbKind[]).filter((kind) =>
      isDriverInstalled(DB_DRIVERS[kind])
    );
  });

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
        if (conn.kind === 'mysql') {
          const res = await conn.query('SHOW DATABASES');
          // 过滤系统库（information_schema/mysql/performance_schema/sys），与 pg/mssql 一致；
          // 大小写不敏感匹配（MySQL 系统库名恒为小写，防御自定义大小写变体）
          return {
            ok: true,
            items: res.rows
              .map((r) => String(Object.values(r)[0]))
              .filter((name) => !MYSQL_SYSTEM_DBS.has(name.toLowerCase()))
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
          error: messageOf(error)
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
        // 非关系型（redis/mongodb）用类型特有实现
        if (conn.listTables) {
          return { ok: true, items: await conn.listTables(database) };
        }
        if (conn.kind === 'mysql') {
          const res = await conn.query(`SHOW TABLES FROM ${quoteIdent('mysql', database)}`);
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
          error: messageOf(error)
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
        return { ok: false, items: [], error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_TEST,
    async (event, config: DbConnectionConfig): Promise<DbConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      try {
        const conn = await createConnection(config);
        await conn.close();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, config.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_CONNECT,
    async (event, config: DbConnectionConfig): Promise<DbConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      // 幂等 + 并发去重：
      // 1) 已连接且配置一致 → 直接成功（树展开与双击表并发 connectDb 不会先断后建互相踩）
      // 2) 连接建立中 → 复用同一 in-flight promise，避免并发 createConnection 重复建连接泄漏
      const existing = connections.get(config.id);
      if (existing) {
        const same =
          existing.kind === config.kind &&
          existing.host === config.host &&
          existing.port === config.port &&
          existing.user === config.user &&
          // SSL 是连接级配置（建连时生效）：PG/MSSQL 变更后必须重建；其余类型无该配置恒相等
          (existing.ssl ?? false) === Boolean(config.ssl) &&
          // PG 连接绑定单一数据库：变更默认库后必须重建（MSSQL 连接池固定 master，无此约束）
          (existing.kind !== 'postgres' || existing.database === config.databases[0]);
        if (same) {
          // 缓存命中不代表连接真的活着（服务端关闭/网络断开后条目仍在池中）：
          // 活性探测失败 → 断开旧连接走新建流程，杜绝“假成功”
          try {
            await existing.ping?.();
            return { ok: true };
          } catch (error) {
            console.error(
              `[db] 连接活性探测失败（${config.name ?? config.host}），正在重建:`,
              messageOf(error)
            );
            await disconnect(config.id);
          }
        } else {
          await disconnect(config.id);
        }
      }
      let inflight = connecting.get(config.id);
      if (!inflight) {
        inflight = (async () => {
          try {
            connections.set(config.id, await createConnection(config));
          } catch (error) {
            // 连接失败不留半死连接；错误由调用方捕获
            connections.delete(config.id);
            throw error;
          }
        })();
        connecting.set(config.id, inflight);
        void inflight.finally(() => connecting.delete(config.id));
      }
      try {
        await inflight;
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, config.kind) };
      }
    }
  );

  ipcMain.handle(IpcChannels.DB_DISCONNECT, (_event, id: string) => disconnect(id));

  // 新建数据库：MySQL/PG 走 CREATE DATABASE；MongoDB/ES 用类型特有实现；Redis 无需建库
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

  // MongoDB 文档写操作：insert / update / delete（渲染层从集合视图调用）
  ipcMain.handle(
    IpcChannels.DB_MONGO_WRITE,
    async (
      _event,
      id: string,
      op: MongoWriteOp,
      db: string,
      collection: string,
      payload: unknown
    ): Promise<MongoWriteResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      if (!conn.mongoWrite) return { ok: false, error: '当前连接类型不支持文档写入' };
      if (!db || !collection) return { ok: false, error: '缺少数据库/集合' };
      // op 白名单：未知值直接拒绝，避免误入删除分支
      const MONGO_OPS = new Set([
        'insert',
        'update',
        'delete',
        'createCollection',
        'dropCollection',
        'dropDatabase'
      ]);
      if (!MONGO_OPS.has(op)) return { ok: false, error: `不支持的操作类型：${op}` };
      try {
        const { count } = await conn.mongoWrite(op, db, collection, payload);
        return { ok: true, count };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  // Elasticsearch 文档写操作：index / update / delete（渲染层从索引视图调用）
  ipcMain.handle(
    IpcChannels.DB_ES_WRITE,
    async (
      _event,
      id: string,
      op: 'insert' | 'update' | 'delete' | 'deleteIndex',
      index: string,
      payload: unknown
    ): Promise<EsWriteResult> => {
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      if (!conn.esWrite) return { ok: false, error: '当前连接类型不支持文档写入' };
      if (!index) return { ok: false, error: '缺少索引名' };
      // op 白名单：未知值直接拒绝，避免误入删除分支
      const ES_OPS = new Set(['insert', 'update', 'delete', 'deleteIndex']);
      if (!ES_OPS.has(op)) return { ok: false, error: `不支持的操作类型：${op}` };
      try {
        const { count } = await conn.esWrite(op, index, payload);
        return { ok: true, count };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  // 连接是否已建立（供渲染层判断是否需要自动连接）
  ipcMain.handle(IpcChannels.DB_IS_CONNECTED, (_event, id: string): boolean => {
    return connections.has(id);
  });

  // 敏感字符串加解密（safeStorage：Windows DPAPI / macOS Keychain）
  ipcMain.handle(IpcChannels.DB_ENCRYPT_SECRET, (event, plain: string) => {
    if (!isTrustedSender(event)) return plain;
    if (!plain || !safeStorage.isEncryptionAvailable()) return plain;
    // 明文长度上限：防渲染层用超大字符串消耗主进程 CPU/内存
    if (plain.length > 1_000_000) return plain;
    return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64');
  });
  ipcMain.handle(IpcChannels.DB_DECRYPT_SECRET, (event, key: string, value: string) => {
    if (!isTrustedSender(event)) return value;
    // 仅允许解密渲染层自身加密存储的 api/代理密文（按 key 白名单），
    // 杜绝被攻陷渲染层用本通道还原 db.connections 等连接密码明文
    if (!DECRYPT_ALLOWED_KEYS.has(key) || !value.startsWith(ENC_PREFIX)) return value;
    if (value.length > 1_400_000) return value; // 对应 1MB 明文 base64 上限
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      return value;
    }
  });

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
      // 非关系型无字段元数据概念
      if (conn.kind !== 'mysql' && conn.kind !== 'postgres' && conn.kind !== 'mssql') {
        return { ok: true, fields: [] };
      }
      try {
        let rows: Record<string, unknown>[] = [];
        if (conn.kind === 'mysql') {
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
        } else {
          // 已排除的关系型类型之外（理论不可达：前面已拦截非 mysql/pg/mssql）
          return { ok: false, fields: [], error: `暂不支持该类型（${conn.kind}）的字段元数据` };
        }
        const fields: DbFieldInfo[] = rows.map((r) => {
          // PG/mssql SQL 别名为 is_primary（PG 返回 boolean / mssql 返回 1-0），MySQL 用 Key=PRI 标记
          const isPrimary =
            r['is_primary'] != null ? Boolean(r['is_primary']) : String(r['Key'] ?? '') === 'PRI';
          const rawOrder = r['primary_order'] ?? r['__pk_order'];
          const primaryOrder = rawOrder != null && rawOrder !== '' ? Number(rawOrder) : undefined;
          // 自增列判定：PG identity（YES）/ 序列默认值；SQL Server is_identity（bit 可能为 true/1/'1'）；MySQL Extra 含 auto_increment
          const rawIdentity = r['is_identity'];
          const isAutoIncrement = Boolean(
            rawIdentity === true ||
            rawIdentity === 1 ||
            rawIdentity === 'YES' ||
            rawIdentity === '1' ||
            String(r['__auto_inc'] ?? '') === 'true' ||
            (typeof r['column_default'] === 'string' && r['column_default'].includes('nextval'))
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
          error: messageOf(error)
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
      // 非关系型无表注释概念
      if (conn.kind !== 'mysql' && conn.kind !== 'postgres' && conn.kind !== 'mssql') {
        return { ok: true, comment: '' };
      }
      try {
        let comment = '';
        if (conn.kind === 'mysql') {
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
        } else {
          const res = await conn.query(
            `SELECT COALESCE(obj_description((quote_ident($1) || '.' || quote_ident($2))::regclass, ''), '') AS comment`,
            [schema || 'public', table]
          );
          comment = String(res.rows[0]?.['comment'] ?? '');
        }
        return { ok: true, comment };
      } catch (error) {
        return {
          ok: false,
          comment: '',
          error: messageOf(error)
        };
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
      // 非关系型无 DDL 概念
      if (conn.kind !== 'mysql' && conn.kind !== 'postgres' && conn.kind !== 'mssql') {
        return { ok: true, sql: '' };
      }
      try {
        if (conn.kind === 'mysql') {
          const res = await conn.query(
            `SHOW CREATE TABLE ${quoteIdent('mysql', database)}.${quoteIdent('mysql', table)}`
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
      } catch (error) {
        return {
          ok: false,
          sql: '',
          error: messageOf(error)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_QUERY,
    async (
      _event,
      id: string,
      sql: string,
      context?: string,
      options?: DbQueryOptions
    ): Promise<DbQueryResult> => {
      const conn = connections.get(id);
      if (!conn) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          error: '未连接数据库'
        };
      }
      const start = Date.now();
      try {
        // context：非关系型查询上下文（mongodb = "db|collection"，es = index，redis/mysql/pg 忽略）
        const result = await conn.query(sql, context ? [context] : undefined, options);
        return { ok: true, ...result, durationMs: Date.now() - start };
      } catch (error) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: Date.now() - start,
          error: messageOf(error)
        };
      }
    }
  );

  // 应用退出时统一关闭全部数据库连接（连接池/长连接常驻主进程，不随窗口销毁释放）
  app.on('before-quit', () => {
    const ids = [...connections.keys()];
    void Promise.allSettled(ids.map((id) => disconnect(id)));
  });
}
