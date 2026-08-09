import { app, ipcMain, safeStorage } from 'electron';
import { ENC_PREFIX, messageOf, quoteIdent } from '@shared/utils';
import { isTrustedSender } from '../trust';
import { DB_DRIVERS } from '../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../drivers/install';
import { clearDriverCache, loadDriverModule } from '../../drivers/loader';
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

const DECRYPT_ALLOWED_KEYS = new Set([
  'yolen.api.requests',
  'yolen.api.history',
  'yolen.api.environments',
  'yolen.api.env',
  SettingKeys.PROXY_PASSWORD
]);

/** 解析连接密码：加密存储的值（enc: 前缀）解密为明文，否则原样返回 */
function resolvePassword(password: string): string {
  if (password.startsWith(ENC_PREFIX)) {
    try {
      return safeStorage.decryptString(Buffer.from(password.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      // 解密失败（换机器/系统密钥变更）：抛明确错误，绝不把密文原文当密码发给驱动
      throw new Error('凭据解密失败（系统密钥已变更？），请重新保存连接密码');
    }
  }
  return password;
}

/** 连接错误信息美化：驱动原始信息 → 可操作提示（含认证失败的常见场景指引） */
function friendlyDbError(error: unknown, kind: DbKind): string {
  let msg = messageOf(error);
  // 脱敏：剥离 URL 式凭据（如 mongodb://user:pass@host），避免错误信息泄漏用户名/密码
  msg = msg.replace(/\/\/[^/@\s]+@/g, '//***@');
  // security_exception / not authorized：Elasticsearch 认证失败时错误 message 即 error.type（如 security_exception）
  if (/authentication failed|auth failed|unauthorized|security_exception|not authorized/i.test(msg)) {
    if (kind === 'mongodb') {
      return '认证失败：本地 MongoDB 默认无认证，请清空用户名和密码后重试；若服务器开启了认证，请确认用户名/密码正确';
    }
    return `认证失败：请检查用户名/密码是否正确（${kind}）`;
  }
  return msg;
}

/** MongoDB 集合/库已存在（NamespaceExists，错误码 48）判定，用于把原生错转成友好提示 */
function isNamespaceExists(error: unknown): boolean {
  const e = error as { code?: unknown; codeName?: unknown };
  return e?.code === 48 || e?.codeName === 'NamespaceExists';
}

/** Elasticsearch 索引已存在（resource_already_exists_exception）判定 */
function isEsAlreadyExists(error: unknown): boolean {
  const e = error as { meta?: { body?: { error?: { type?: string } } } };
  return e?.meta?.body?.error?.type === 'resource_already_exists_exception';
}

/**
 * PG 类型串：information_schema 的 data_type 补长度/精度与数组元素类型。
 * character varying → varchar(n)、numeric 补 (precision,scale)、数组列用 udt_name 还原元素类型。
 * 与 mssql 分支（类型 + 长度/精度拼接）语义对齐，避免 DDL/字段表头丢失类型信息。
 */
function pgColumnType(r: Record<string, unknown>): string {
  const raw = String(r['data_type'] ?? '');
  // 数组列：data_type 恒为 ARRAY，用 udt_name（如 _text / _int4）还原为 text[] / int4[]
  if (raw === 'ARRAY' && r['udt_name']) {
    return `${String(r['udt_name']).replace(/^_/, '')}[]`;
  }
  const base =
    raw === 'character varying' ? 'varchar' : raw === 'character' ? 'char' : raw;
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
function mssqlDdlType(r: Record<string, unknown>): string {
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

interface ActiveConnection {
  kind: DbKind;
  /** 连接配置快照（幂等重连比较用） */
  host?: string;
  port?: number;
  user?: string;
  /** 实际绑定的默认库（PostgreSQL 连接固定单库，用于多库校验） */
  database?: string;
  /** 是否启用 SSL（PostgreSQL 建连时生效；编辑连接后幂等比较用） */
  ssl?: boolean;
  close: () => Promise<void>;
  /** 活性探测：重连/复用前验证连接真实可用（未实现则视为可用） */
  ping?: () => Promise<void>;
  query: (
    sql: string,
    params?: unknown[],
    options?: DbQueryOptions
  ) => Promise<{
    fields: string[];
    rows: Record<string, unknown>[];
    rowCount: number;
    /** MongoDB/ES 分页：是否还有更多 */
    hasMore?: boolean;
  }>;
  /** 类型特有：列出库 / 索引（redis / mongodb / es 各自实现；mysql / pg 走 query SQL） */
  listDatabases?: () => Promise<string[]>;
  /** 类型特有：列出库下的表 / 集合 / keys（同上） */
  listTables?: (database: string) => Promise<string[]>;
  /** 类型特有：新建数据库（mongodb 建集合隐式建库 / es 建索引；mysql/pg 走 query SQL） */
  createDatabase?: (name: string) => Promise<void>;
  /** MongoDB 文档写操作（insert / update / delete，仅 mongodb 实现） */
  mongoWrite?: (
    op: MongoWriteOp,
    db: string,
    collection: string,
    payload: unknown
  ) => Promise<{ count: number }>;
  /** Elasticsearch 文档/索引写操作（index / update / delete / deleteIndex，仅 es 实现） */
  esWrite?: (
    op: 'insert' | 'update' | 'delete' | 'deleteIndex',
    index: string,
    payload: unknown
  ) => Promise<{ count: number }>;
}

/** 简单值 → 通用表格结构（redis 命令结果 / 文档等非关系型数据归一化） */
function toRows(value: unknown): {
  fields: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
} {
  if (Array.isArray(value)) {
    // SCAN 结果 [cursor, keys[]]（ioredis cursor 为字符串）
    if (
      value.length === 2 &&
      (typeof value[0] === 'string' || typeof value[0] === 'number') &&
      Array.isArray(value[1]) &&
      (value[1] as unknown[]).every((v) => typeof v === 'string')
    ) {
      const keys = value[1] as string[];
      return { fields: ['key'], rows: keys.map((k) => ({ key: k })), rowCount: keys.length };
    }
    return {
      fields: ['value'],
      rows: (value as unknown[]).map((v) => ({ value: sanitize(v) })),
      rowCount: (value as unknown[]).length
    };
  }
  if (value !== null && typeof value === 'object') {
    const obj = sanitize(value) as Record<string, unknown>;
    const keys = Object.keys(obj);
    return { fields: keys, rows: [obj], rowCount: 1 };
  }
  return { fields: ['result'], rows: [{ result: value }], rowCount: 1 };
}

/** 活跃连接池：id → 连接（主进程常驻，按配置 id 管理） */
const connections = new Map<string, ActiveConnection>();
/** 连接建立中（id → in-flight promise）：并发 connectDb 复用同一建立过程，避免重复建连接泄漏 */
const connecting = new Map<string, Promise<void>>();

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（DB_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
function loadDriver(kind: DbKind): unknown {
  return loadDriverModule(DB_DRIVERS[kind]);
}

/** 行数据安全序列化：BigInt/Date/Buffer 等转为 IPC 可克隆的值 */
function sanitize(value: unknown, transform?: (v: unknown) => unknown): unknown {
  // transform 钩子：类型实例 → 可序列化值（如 Mongo ObjectId → 24 位 hex 字符串），递归处处生效
  if (transform) {
    const t = transform(value);
    if (t !== value) return sanitize(t, transform);
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, transform));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitize(v, transform)])
    );
  }
  return value;
}

async function disconnect(id: string): Promise<void> {
  const conn = connections.get(id);
  if (conn) {
    connections.delete(id);
    try {
      await conn.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

function buildConnectOptions(config: DbConnectionConfig) {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    // 加密存储的密码在此解密
    password: resolvePassword(config.password),
    // 以选定的第一个数据库作为连接默认库（表查询可跨库，不受此限制）
    database: config.databases[0] ?? undefined
  };
}

/** 按配置创建连接（驱动按需加载：MySQL / PostgreSQL） */
/** 查询结果行数硬上限：防大表全量拉取冻结内存/UI */
const QUERY_ROW_LIMIT = 1000;

/** 查询超时（毫秒）：mysql2 客户端侧上限，对齐 pg statement_timeout / mssql requestTimeout，防挂起占用连接 */
const QUERY_TIMEOUT_MS = 30_000;

/** MySQL 系统库（SHOW DATABASES 结果中过滤，与 pg/mssql 的系统库过滤一致） */
const MYSQL_SYSTEM_DBS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

function limitRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.length > QUERY_ROW_LIMIT ? rows.slice(0, QUERY_ROW_LIMIT) : rows;
}

/**
 * 关系型查询结果归一化：sanitize 序列化 + 行数截断 + 结果组装（mysql/pg/mssql 共用）。
 * fields 由调用方提供（驱动字段名或行键并集）；截断时置 hasMore 供渲染层提示。
 */
function normalizeRows(
  rows: unknown[],
  fieldNames: string[]
): { fields: string[]; rows: Record<string, unknown>[]; rowCount: number; hasMore?: boolean } {
  const truncated = rows.length > QUERY_ROW_LIMIT;
  const capped = limitRows(rows.map((r) => sanitize(r) as Record<string, unknown>));
  return { fields: fieldNames, rows: capped, rowCount: capped.length, hasMore: truncated };
}

async function createConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  if (config.kind === 'mysql') {
    const driver = loadDriver('mysql') as {
      createConnection: (opts: Record<string, unknown>) => Promise<{
        end: () => Promise<void>;
        query: (
          sql: string | { sql: string; timeout: number },
          values?: unknown[]
        ) => Promise<unknown>;
        on: (ev: string, fn: (err: Error) => void) => void;
        /** mysql2 连接状态（'closed' 表示连接已失效，服务端断开/网络错误后） */
        state?: string;
      }>;
    };
    const conn = await driver.createConnection({
      ...buildConnectOptions(config),
      connectTimeout: 10_000,
      // 连接字符集 utf8mb4：完整支持中文/emoji 等 4 字节字符（mysql2 默认 utf8mb3，插入 emoji 会报错或乱码）
      charset: 'UTF8MB4_UNICODE_CI',
      // 日期列以原生字符串返回（不转 JS Date），避免 ISO 格式被 MySQL 拒绝
      dateStrings: true,
      // BIGINT 大数（雪花 ID 等）以字符串返回，避免 JS 浮点静默丢精度（开启 supportBigNumbers 时必须同时开启）
      supportBigNumbers: true,
      bigNumberStrings: true
    });
    // 服务端断连等异步错误必须监听，否则 mysql2 抛 uncaughtException 崩溃主进程（与 pg/redis 一致）
    conn.on('error', (err: Error) => {
      console.error(`[mysql] 连接错误（${config.name ?? config.host}）:`, err?.message ?? err);
      // 连接已失效：从池中移除（残留 closed 连接会让后续查询反复失败；下次操作走 connectDb 幂等重建）
      void disconnect(config.id);
    });
    return {
      kind: 'mysql',
      host: config.host,
      port: config.port,
      user: config.user,
      close: () => conn.end(),
      ping: async () => {
        await conn.query('SELECT 1');
      },
      query: async (sql, params) => {
        try {
          // 查询超时保护：客户端侧 30s 上限（对齐 pg statement_timeout / mssql requestTimeout）
          const [rows, fields] = (await conn.query({ sql, timeout: QUERY_TIMEOUT_MS }, params)) as [
            unknown,
            { map: (fn: (f: { name: string }) => string) => string[] } | undefined
          ];
          const fieldNames = fields?.map((f) => f.name) ?? [];
          if (Array.isArray(rows)) {
            return normalizeRows(rows, fieldNames);
          }
          const header = rows as { affectedRows?: number };
          return { fields: [], rows: [], rowCount: header.affectedRows ?? 0 };
        } catch (error) {
          // 连接已失效（服务端断开/网络错误）：从池中移除，避免残留 closed 连接反复报错；
          // 下次操作（刷新/重连）走 connectDb 的 ping 活性探测 → 自动重建
          if (conn.state === 'closed') {
            void disconnect(config.id);
          }
          throw error;
        }
      }
    };
  }

  if (config.kind === 'redis') return createRedisConnection(config);
  if (config.kind === 'mongodb') return createMongoConnection(config);
  if (config.kind === 'es') return createEsConnection(config);
  if (config.kind === 'mssql') return createMssqlConnection(config);

  // PostgreSQL 专用分支（显式守卫：后续新增类型不得误走 pg 连接逻辑）
  if (config.kind !== 'postgres') {
    throw new Error(`不支持的数据库类型：${config.kind}`);
  }
  const driver = loadDriver('postgres') as {
    Client: new (opts: Record<string, unknown>) => {
      connect: () => Promise<void>;
      end: () => Promise<void>;
      query: (
        sql: string,
        values?: unknown[]
      ) => Promise<{
        fields: { name: string }[];
        rows: unknown[];
        rowCount: number | null;
      }>;
    };
  };
  const client = new driver.Client({
    ...buildConnectOptions(config),
    connectionTimeoutMillis: 10_000,
    // SSL：配置开启后启用（自签名证书放行，兼容云端强制 SSL 的 PostgreSQL；服务端要求 SSL 时否则连不上）
    ...(config.ssl ? { ssl: { rejectUnauthorized: false } } : {})
  });
  // PG 服务器断连/会话被终止时若无 error 监听会抛 uncaughtException 崩溃主进程
  (client as unknown as { on: (ev: string, fn: (e: Error) => void) => void }).on(
    'error',
    (err: Error) => {
      console.error(`[pg] 连接错误（${config.name ?? config.host}）:`, err?.message ?? err);
    }
  );
  await client.connect();
  // 查询超时保护：单条查询 30s 上限，防挂起阻塞该连接后续所有操作
  try {
    await client.query("SET statement_timeout = '30s'");
  } catch {
    // 设置失败不阻断（部分环境不允许 SET）
  }
  return {
    kind: 'postgres',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录实际绑定库：PG 连接固定单库，供 listTables 校验请求库避免跨库误导
    database: config.databases[0],
    // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    ssl: Boolean(config.ssl),
    close: () => client.end(),
    ping: async () => {
      await client.query('SELECT 1');
    },
    query: async (sql, params) => {
      const res = await client.query(sql, params);
      return normalizeRows(
        res.rows,
        res.fields.map((f) => f.name)
      );
    }
  };
}

/** 创建 Redis 连接（ioredis）：按 db 编号维护独立客户端，避免 SELECT 状态串扰 */
async function createRedisConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('redis') as {
    Redis: new (opts: Record<string, unknown>) => RedisInstance;
  };
  type RedisInstance = {
    connect: () => Promise<void>;
    quit: () => Promise<void>;
    disconnect: () => void;
    call: (cmd: string, ...args: unknown[]) => Promise<unknown>;
  };
  // 每个 db 一个独立连接（创建时固定 db 编号），彻底消除 SELECT n 并发交错读到错误库
  const clients = new Map<string, { client: RedisInstance; dead: boolean }>();
  const getClient = async (db: string): Promise<RedisInstance> => {
    const key = String(Number(db) || 0);
    let entry = clients.get(key);
    // 断线后标记 dead 的 client 重建：retryStrategy 为 null 不自动重连，缓存断线 client 会让所有命令持续失败
    if (entry?.dead) {
      clients.delete(key);
      entry = undefined;
    }
    if (!entry) {
      const client = new driver.Redis({
        host: config.host,
        port: config.port,
        password: config.password ? resolvePassword(config.password) : undefined,
        db: Number(key),
        lazyConnect: true,
        connectTimeout: 10_000,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null
      });
      // 服务端断连等异步错误必须监听，否则 ioredis 抛 uncaughtException 崩溃主进程
      (client as unknown as { on: (ev: string, fn: (e: Error) => void) => void }).on(
        'error',
        (err: Error) => {
          console.error(
            `[redis] 连接错误（${config.name ?? config.host} db${key}）:`,
            err?.message ?? err
          );
        }
      );
      await client.connect();
      entry = { client, dead: false };
      clients.set(key, entry);
    }
    return entry.client;
  };
  // 立即建立 db0 真实连接：Redis 为懒连接，若服务端已关闭 connect() 在此抛错，
  // 避免 DB_TEST / 新建连接在服务端不可达时“假成功”
  await getClient('0');
  return {
    kind: 'redis',
    host: config.host,
    port: config.port,
    user: config.user,
    close: async () => {
      for (const { client } of clients.values()) {
        try {
          await client.quit();
        } catch {
          client.disconnect();
        }
      }
      clients.clear();
    },
    ping: async () => {
      // 服务端关闭后连接条目仍在池中，但底层已断（status 'end'）：PING 会抛错，供重连时探测
      const client = await getClient('0');
      await client.call('PING');
    },
    query: async (cmd, params) => {
      // context（params[0]）= db 编号；缺省用 0
      const dbKey = String(params?.[0] ?? '0');
      const client = await getClient(dbKey);
      // 解析命令：支持引号包裹参数及 \" 转义（如 SET key "hello \"world\""）
      const tokens: string[] = [];
      const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(cmd.trim()))) {
        const raw = m[1] ?? m[2] ?? m[3] ?? '';
        // 还原转义（\" → "，\\ → \）
        const unescaped = raw.replace(/\\(.)/g, '$1');
        tokens.push(unescaped);
      }
      if (tokens.length === 0) return { fields: [], rows: [], rowCount: 0 };
      const name = tokens[0]!.toUpperCase();
      try {
        const raw = await client.call(name, ...tokens.slice(1));
        const normalized = toRows(raw);
        // 大 key 保护：结果超 QUERY_ROW_LIMIT 截断并标记 hasMore（与关系型一致），防打爆内存与 IPC 大包
        if (normalized.rows.length > QUERY_ROW_LIMIT) {
          return {
            ...normalized,
            rows: normalized.rows.slice(0, QUERY_ROW_LIMIT),
            hasMore: true
          };
        }
        return normalized;
      } catch (error) {
        // 连接类错误（断线/被服务端关闭）：标记该 db client 失效，下次操作自动重建而非持续失败
        if (/closed|ended|ECONNREFUSED|socket|connect/i.test(messageOf(error))) {
          const entry = clients.get(dbKey);
          if (entry) entry.dead = true;
        }
        throw error;
      }
    },
    listDatabases: async () => {
      // 服务器 CONFIG databases 决定 db 数（Redis 6+ 需 ACL 权限，失败回退默认 16 个）
      try {
        const client = await getClient('0');
        const res = (await client.call('CONFIG', 'GET', 'databases')) as [string, string][];
        const count = Number(res?.[0]?.[1]);
        if (Number.isFinite(count) && count > 0 && count <= 1024) {
          return Array.from({ length: count }, (_, i) => String(i));
        }
      } catch {
        // 权限不足 / 服务器不支持：回退默认 16 个 db
      }
      return Array.from({ length: 16 }, (_, i) => String(i));
    },
    listTables: async (database) => {
      // 目标 db 的独立客户端上直接 SCAN（无需 SELECT，无串扰）
      const client = await getClient(database);
      const keys: string[] = [];
      let cursor = '0';
      do {
        const [next, batch] = (await client.call('SCAN', cursor, 'COUNT', '500')) as [
          string,
          string[]
        ];
        keys.push(...batch);
        cursor = next;
      } while (cursor !== '0' && keys.length < 2000);
      return keys;
    }
  };
}

/** mongodb FindCursor 最小链式类型：maxTimeMS/skip/limit 均返回自身，支持连续链式调用 */
interface MongoFindCursor {
  maxTimeMS(ms: number): MongoFindCursor;
  skip(n: number): MongoFindCursor;
  limit(n: number): MongoFindCursor;
  toArray(): Promise<Record<string, unknown>[]>;
}

/** 创建 MongoDB 连接：query 为 JSON 过滤器（params[0] = "db|collection"） */
async function createMongoConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('mongodb') as {
    MongoClient: new (
      uri: string,
      opts: Record<string, unknown>
    ) => {
      connect: () => Promise<void>;
      close: () => Promise<void>;
      db: (name?: string) => {
        listCollections: () => Promise<{ toArray: () => Promise<{ name: string }[]> }>;
        createCollection: (name: string) => Promise<unknown>;
        dropCollection: (name: string) => Promise<unknown>;
        dropDatabase: () => Promise<unknown>;
        collection: (name: string) => {
          find: (filter: Record<string, unknown>) => MongoFindCursor;
          insertMany: (docs: Record<string, unknown>[]) => Promise<{ insertedCount: number }>;
          replaceOne: (
            filter: Record<string, unknown>,
            doc: Record<string, unknown>
          ) => Promise<{ modifiedCount: number }>;
          deleteOne: (filter: Record<string, unknown>) => Promise<{ deletedCount: number }>;
        };
        admin: () => {
          listDatabases: () => Promise<{ databases: { name: string }[] }>;
        };
        command: (cmd: Record<string, unknown>) => Promise<unknown>;
      };
    };
    ObjectId: new (id?: string) => { toHexString: () => string };
  };
  const password = resolvePassword(config.password);
  // 仅当用户名与密码都非空时才拼认证段：
  // - 避免空用户名 + 密码产生 `:pass@` 无效 URI（驱动抛 MongoParseError）
  // - 避免用户名非空 + 空密码产生 `user:@` 空凭据段，向无认证服务器误发凭据触发 Authentication failed
  // - 服务器开启认证时用户需填写用户名和密码（表单已支持）
  const auth = config.user && password
    ? `${encodeURIComponent(config.user)}:${encodeURIComponent(password)}@`
    : '';
  const uri = `mongodb://${auth}${config.host}:${config.port}/`;
  const client = new driver.MongoClient(uri, {
    connectTimeoutMS: 10_000,
    serverSelectionTimeoutMS: 10_000,
    // 与 MySQL(30s)/PG/mssql 统一：慢查询 30s 后中断，避免无限挂起占住连接
    socketTimeoutMS: 30_000
  });
  await client.connect();
  /** 还原 _id → ObjectId：{ buffer: '0x…' }（旧序列化）、{$oid:'…'}（EJSON 标准）或 24 位 hex 字符串 */
  const toBsonId = (filter: Record<string, unknown>): Record<string, unknown> => {
    const id = filter._id;
    if (id && typeof id === 'object' && !Array.isArray(id)) {
      const obj = id as Record<string, unknown>;
      if (typeof obj['$oid'] === 'string' && /^[0-9a-fA-F]{24}$/.test(obj['$oid'])) {
        return { ...filter, _id: new driver.ObjectId(obj['$oid']) };
      }
      const buffer = obj.buffer;
      if (typeof buffer === 'string' && buffer.startsWith('0x')) {
        return { ...filter, _id: new driver.ObjectId(buffer.slice(2)) };
      }
    }
    if (typeof id === 'string' && /^[0-9a-fA-F]{24}$/.test(id)) {
      return { ...filter, _id: new driver.ObjectId(id) };
    }
    return filter;
  };
  return {
    kind: 'mongodb',
    host: config.host,
    port: config.port,
    user: config.user,
    close: () => client.close(),
    ping: async () => {
      await client.db().command({ ping: 1 });
    },
    query: async (filterJson, params, options) => {
      const [dbName = '', collection = ''] = String(params?.[0] ?? '').split('|');
      if (!dbName || !collection) throw new Error('请选择集合后再查询');
      // _id 查询还原 ObjectId（与写路径 toBsonId 一致），否则按 _id 查文档永远匹配不到
      const filter = filterJson.trim()
        ? toBsonId(JSON.parse(filterJson) as Record<string, unknown>)
        : {};
      // 分页：每页 500，多取 1 条探测是否还有更多
      const offset = options?.offset ?? 0;
      const limit = 500;
      const docs = await client
        .db(dbName)
        .collection(collection)
        .find(filter)
        .maxTimeMS(30_000)
        .skip(offset)
        .limit(limit + 1)
        .toArray();
      const hasMore = docs.length > limit;
      const page = docs.slice(0, limit);
      // 文档归一化：顶层字段并集为列
      const keys = new Set<string>();
      page.forEach((d) => Object.keys(d as Record<string, unknown>).forEach((k) => keys.add(k)));
      return {
        fields: [...keys],
        rows: page.map((d) => {
          const row: Record<string, unknown> = {};
          for (const k of keys) {
            row[k] = (d as Record<string, unknown>)[k];
          }
          // ObjectId 显示为 24 位 hex 字符串（而非 {buffer:'0x…'}），嵌套字段同样还原
          return sanitize(row, (v) =>
            v instanceof driver.ObjectId ? v.toHexString() : v
          ) as Record<string, unknown>;
        }),
        rowCount: page.length,
        hasMore
      };
    },
    listDatabases: async () => {
      // admin() 是 Db 的方法（mongodb 驱动），MongoClient 无此方法
      const res = await client.db().admin().listDatabases();
      return res.databases.map((d) => d.name);
    },
    listTables: async (database) => {
      const res = await client.db(database).listCollections();
      const cols = await res.toArray();
      return cols.map((c) => c.name);
    },
    // MongoDB 无显式建库：创建首个集合即隐式创建数据库（集合名 init 作占位，可后删）
    createDatabase: async (name) => {
      try {
        await client.db(name).createCollection('init');
      } catch (error) {
        if (isNamespaceExists(error)) {
          throw new Error(`数据库「${name}」已存在`, { cause: error });
        }
        throw error;
      }
    },
    // MongoDB 文档/集合/库写操作：insert / update（整体替换）/ delete / 集合与库管理
    mongoWrite: async (op, dbName, collectionName, payload) => {
      if (op === 'dropDatabase') {
        await client.db(dbName).dropDatabase();
        return { count: 0 };
      }
      if (op === 'createCollection') {
        try {
          await client.db(dbName).createCollection(collectionName);
        } catch (error) {
          if (isNamespaceExists(error)) {
            throw new Error(`集合「${collectionName}」已存在`, { cause: error });
          }
          throw error;
        }
        return { count: 0 };
      }
      if (op === 'dropCollection') {
        await client.db(dbName).dropCollection(collectionName);
        return { count: 0 };
      }
      const col = client.db(dbName).collection(collectionName);
      if (op === 'insert') {
        const docs = (Array.isArray(payload) ? payload : [payload]) as Record<string, unknown>[];
        const res = await col.insertMany(docs);
        return { count: res.insertedCount };
      }
      if (op === 'update') {
        // 渲染层约定 payload = { _id, doc }（与 ES 分支一致）；_id 还原 ObjectId 后作 filter
        const { _id, doc } = payload as { _id: unknown; doc: Record<string, unknown> };
        // 整体替换（replaceOne）：编辑时删除的字段真正移除，而不是 $set 合并残留；
        // _id 不可变，剥掉 replacement 内 _id 避免 ImmutableFieldError
        const replacement = { ...doc };
        delete replacement['_id'];
        const res = await col.replaceOne(toBsonId({ _id }), replacement);
        return { count: res.modifiedCount };
      }
      const res = await col.deleteOne(toBsonId(payload as Record<string, unknown>));
      return { count: res.deletedCount };
    }
  };
}

/** mssql Request 的最小链式类型（input 返回自身，支持连续绑定参数） */
interface MssqlRequest {
  input(name: string, value: unknown): MssqlRequest;
  query(sqlStr: string): Promise<{
    recordset?: Record<string, unknown>[];
    rowsAffected?: number[];
  }>;
}

/**
 * 创建 SQL Server 连接（mssql 驱动）：query 为 SQL 字符串，库与表用系统表列出。
 * 模式与 mysql/pg 一致（loadDriver + 强类型 cast 到具体 driver 形态）。
 */
async function createMssqlConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('mssql') as {
    connect: (cfg: Record<string, unknown>) => Promise<{
      request: () => MssqlRequest;
      on: (ev: string, fn: (e: Error) => void) => void;
      close: () => Promise<void>;
    }>;
  };
  const password = config.password ? resolvePassword(config.password) : undefined;
  const pool = await driver.connect({
    server: config.host,
    port: config.port,
    user: config.user || undefined,
    password,
    database: 'master',
    // encrypt 随配置切换：云端强制加密（Azure SQL）须 encrypt:true，否则连接被拒；自签名证书一律放行
    options: { encrypt: Boolean(config.ssl), trustServerCertificate: true },
    connectionTimeout: 10_000,
    requestTimeout: 30_000
  });
  // 监听连接池异步错误，防主进程崩溃
  pool.on('error', (err: Error) => {
    console.error(`[mssql] 连接池错误（${config.name ?? config.host}）:`, err?.message ?? err);
  });
  return {
    kind: 'mssql',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录加密配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    ssl: Boolean(config.ssl),
    close: () => pool.close(),
    ping: async () => {
      await pool.request().query('SELECT 1');
    },
    query: async (sqlStr, params) => {
      let req = pool.request();
      if (params) {
        params.forEach((p, i) => {
          req = req.input(`p${i}`, p);
        });
      }
      const result = await req.query(sqlStr);
      // mssql：SELECT 返回 recordset（行集），其他返回 rowsAffected
      if (Array.isArray(result.recordset) && result.recordset.length > 0) {
        const rows = result.recordset as Record<string, unknown>[];
        const keys = new Set<string>();
        rows.forEach((r) => Object.keys(r).forEach((k) => keys.add(k)));
        return normalizeRows(rows, [...keys]);
      }
      return {
        fields: [],
        rows: [],
        rowCount: result.rowsAffected?.[0] ?? 0
      };
    },
    listDatabases: async () => {
      const r = await pool
        .request()
        .query(
          "SELECT name FROM sys.databases WHERE name NOT IN ('master','tempdb','model','msdb') ORDER BY name"
        );
      return ((r.recordset ?? []) as { name: string }[]).map((x) => x.name);
    },
    listTables: async (database) => {
      // 不执行 USE 切换（连接池会串库）；返回 "schema|table" 格式（与 PG 一致），
      // 前端 parseTableEntries 按 | 解析出真实 schema（默认 dbo），避免回退 public 导致表打不开
      const dbRef = quoteIdent('mssql', database);
      // 表 + 视图（视图用 DROP VIEW 删除，树中与表同级展示）
      const r = await pool.request().query(
        `SELECT s.name AS SCHEMA_NAME, t.name AS TABLE_NAME
           FROM ${dbRef}.sys.tables t
           JOIN ${dbRef}.sys.schemas s ON s.schema_id = t.schema_id
           WHERE t.is_ms_shipped = 0
         UNION ALL
         SELECT s.name AS SCHEMA_NAME, v.name AS TABLE_NAME
           FROM ${dbRef}.sys.views v
           JOIN ${dbRef}.sys.schemas s ON s.schema_id = v.schema_id
           WHERE v.is_ms_shipped = 0
         ORDER BY SCHEMA_NAME, TABLE_NAME`
      );
      return ((r.recordset ?? []) as { SCHEMA_NAME: string; TABLE_NAME: string }[]).map(
        (x) => `${x.SCHEMA_NAME}|${x.TABLE_NAME}`
      );
    }
  };
}

/** 创建 Elasticsearch 连接：query 为 DSL body JSON（params[0] = index） */
async function createEsConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('es') as {
    Client: new (opts: Record<string, unknown>) => {
      close: () => Promise<void>;
      ping: () => Promise<unknown>;
      search: (opts: {
        index?: string;
        body?: Record<string, unknown>;
        size?: number;
        from?: number;
      }) => Promise<{
        hits: { hits: Array<{ _index: string; _id: string; _source: Record<string, unknown> }> };
        /** 聚合（aggs）桶结果：DSL 含 aggs 时透传 */
        aggregations?: Record<string, unknown>;
      }>;
      cat: {
        indices: (opts: Record<string, unknown>) => Promise<Array<{ index?: string }>>;
      };
      indices: {
        create: (opts: { index: string }) => Promise<unknown>;
        delete: (opts: { index: string }) => Promise<unknown>;
      };
      index: (opts: {
        index: string;
        id?: string;
        document: Record<string, unknown>;
      }) => Promise<unknown>;
      update: (opts: {
        index: string;
        id: string;
        doc: Record<string, unknown>;
      }) => Promise<unknown>;
      delete: (opts: { index: string; id: string }) => Promise<unknown>;
    };
  };
  // host 可能已含协议/端口（如 https://es.example.com:9243），避免重复拼接
  const base = config.host.trim().startsWith('http')
    ? config.host.trim()
    : `http://${config.host.trim()}`;
  let node: string;
  try {
    const u = new URL(base);
    if (!u.port) u.port = String(config.port || 9200);
    node = u.toString().replace(/\/$/, '');
  } catch {
    // 解析失败回退简单拼接
    node = `${base}:${config.port}`;
  }
  const password = resolvePassword(config.password);
  const client = new driver.Client({
    node,
    auth: config.user ? { username: config.user, password } : undefined,
    // 与 MySQL / PG / Redis / MongoDB 统一：连接超时 10s
    requestTimeout: 10_000
  });
  try {
    await client.ping();
  } catch (error) {
    // 探测失败时释放新建的连接（含 keep-alive agent），避免反复测试连接累积句柄
    await client.close().catch(() => undefined);
    throw error;
  }
  return {
    kind: 'es',
    host: config.host,
    port: config.port,
    user: config.user,
    close: () => client.close(),
    ping: async () => {
      await client.ping();
    },
    query: async (dslJson, params, options) => {
      const index = String(params?.[0] ?? '');
      if (!index) throw new Error('请选择索引后再查询');
      const body = dslJson.trim()
        ? (JSON.parse(dslJson) as Record<string, unknown>)
        : { query: { match_all: {} } };
      // 分页：每页 200，多取 1 条探测是否还有更多
      const offset = options?.offset ?? 0;
      const size = 200;
      const res = await client.search({ index, body, from: offset, size: size + 1 });
      const hasMore = res.hits.hits.length > size;
      const hits = res.hits.hits.slice(0, size);
      const keys = new Set<string>(['_id']);
      hits.forEach((h) => Object.keys(h._source ?? {}).forEach((k) => keys.add(k)));
      return {
        fields: [...keys],
        rows: hits.map((h) => {
          const src = h._source ?? {};
          const row: Record<string, unknown> = { _id: h._id };
          for (const k of keys) {
            if (k !== '_id') row[k] = src[k];
          }
          return sanitize(row) as Record<string, unknown>;
        }),
        // 聚合 DSL（aggs）的桶结果透传展示，避免被静默丢弃
        aggregations: res.aggregations
          ? (sanitize(res.aggregations) as Record<string, unknown>)
          : undefined,
        rowCount: hits.length,
        hasMore
      };
    },
    listDatabases: async () => {
      const res = await client.cat.indices({ format: 'json' });
      return res
        .map((r) => r.index ?? '')
        .filter((name) => name && !name.startsWith('.'))
        .sort();
    },
    // ES 的「库」即索引：新建索引即建库
    createDatabase: async (name) => {
      try {
        await client.indices.create({ index: name });
      } catch (error) {
        if (isEsAlreadyExists(error)) {
          throw new Error(`索引「${name}」已存在`, { cause: error });
        }
        throw error;
      }
    },
    // ES 文档/索引写操作：insert / update / delete / deleteIndex
    esWrite: async (op, index, payload) => {
      if (op === 'deleteIndex') {
        await client.indices.delete({ index });
        return { count: 0 };
      }
      if (op === 'insert') {
        const doc = { ...(payload as Record<string, unknown>) };
        // 文档中可带 _id 指定文档 id；其余字段作为文档体
        const id = typeof doc['_id'] === 'string' ? doc['_id'] : undefined;
        delete doc['_id'];
        await client.index({ index, id, document: doc });
        return { count: 1 };
      }
      if (op === 'update') {
        // 渲染层约定 payload = { _id, doc }；_id 是 ES 文档 id（元数据字段）
        const { _id, doc } = payload as { _id: string; doc: Record<string, unknown> };
        // 全量替换（client.index）：编辑框展示的是整文档，删除字段后旧值不应残留
        // （update+doc 是字段级合并，会保留已删除的字段）
        const body = { ...doc };
        delete body['_id'];
        await client.index({ index, id: _id, document: body });
        return { count: 1 };
      }
      const { _id } = payload as { _id: string };
      await client.delete({ index, id: _id });
      return { count: 1 };
    }
  };
}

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
