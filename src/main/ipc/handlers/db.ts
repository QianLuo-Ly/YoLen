import { app, ipcMain, safeStorage } from 'electron';
import { existsSync, readdirSync } from 'fs';
import { copyFile, mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { messageOf, quoteIdent } from '@shared/utils';
import { isTrustedSender } from '../trust';
import {
  IpcChannels,
  type DbConnectionConfig,
  type DbConnectResult,
  type DbCreateResult,
  type DbDdlResult,
  type DbFieldInfo,
  type DbFieldsResult,
  type DbKind,
  type DbListResult,
  type DbQueryOptions,
  type DbQueryResult,
  type DbTableCommentResult,
  type EsWriteResult,
  type MongoWriteOp,
  type MongoWriteResult
} from '@shared/types';

/** 加密后的密码前缀标记 */
const ENC_PREFIX = 'enc:';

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
  const msg = messageOf(error);
  if (/authentication failed|auth failed|unauthorized/i.test(msg)) {
    if (kind === 'mongodb') {
      return '认证失败：本地 MongoDB 默认无认证，请清空用户名和密码后重试；若服务器开启了认证，请确认用户名/密码正确';
    }
    return `认证失败：请检查用户名/密码是否正确（${kind}）`;
  }
  return msg;
}

interface ActiveConnection {
  kind: DbKind;
  close: () => Promise<void>;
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
/** 驱动模块缓存（按需加载一次） */
const driverCache = new Map<DbKind, unknown>();

/** 类型 → 驱动文件名（esbuild 产物命名；es 走官方 SDK 同样需下载） */
const DRIVER_FILES: Record<DbKind, string> = {
  mysql: 'mysql2.cjs',
  postgres: 'pg.cjs',
  redis: 'ioredis.cjs',
  mongodb: 'mongodb.cjs',
  es: 'es.cjs',
  mssql: 'mssql.cjs'
};

/**
 * 驱动下载源（项目内维护的"官网下载链接"）。
 * 每个驱动由 scripts/build-drivers.mjs 从官方 npm 包打包为单文件，发布到下方 URL 前缀下。
 * 点击「下载驱动」→ 实时 fetch {DRIVER_BASE_URL}/{DRIVER_FILES[kind]} 到 userData/drivers/。
 * 默认前缀可部署到 GitHub Releases（仓库名 yolen-app/drivers）；也可用环境变量 YOLEN_DRIVER_URL 覆盖。
 */
const DRIVER_BASE_URL =
  process.env.YOLEN_DRIVER_URL ?? 'https://github.com/yolen-app/drivers/releases/latest/download';

/** 驱动统一管理目录：userData/drivers */
function driverDir(): string {
  return join(app.getPath('userData'), 'drivers');
}

function driverPath(kind: DbKind): string {
  return join(driverDir(), DRIVER_FILES[kind]);
}

/** 开发模式的本地驱动源（项目 drivers/ 统一管理；dev 下 appPath/cwd 均可能指向项目根） */
function localDriverSource(kind: DbKind): string {
  const fileName = DRIVER_FILES[kind];
  const candidates = [
    join(app.getAppPath(), 'drivers', fileName),
    join(process.cwd(), 'drivers', fileName)
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

/**
 * 下载 / 就绪驱动文件到统一管理目录。
 * 实时下载：走项目维护的驱动下载链接（DRIVER_BASE_URL）；开发模式下载失败时回退本地 drivers/ 复制。
 */
async function ensureDriver(kind: DbKind): Promise<{ ok: boolean; error?: string }> {
  const target = driverPath(kind);
  if (existsSync(target)) return { ok: true };

  // 开发模式本地兜底（离线 / 链接不可用时仍可开发测试）
  const fallbackLocal = async (): Promise<boolean> => {
    if (app.isPackaged) return false;
    const source = localDriverSource(kind);
    if (!existsSync(source)) return false;
    await copyFile(source, target);
    return true;
  };

  try {
    await mkdir(driverDir(), { recursive: true });
    const url = `${DRIVER_BASE_URL}/${DRIVER_FILES[kind]}`;
    // 下载 60s 超时：网络黑洞时给出可重试的错误而非无限转圈
    const response = await fetch(url, {
      headers: { Accept: 'application/octet-stream' },
      signal: AbortSignal.timeout(60_000)
    });
    if (response.ok) {
      const buffer = Buffer.from(await response.arrayBuffer());
      await writeFile(target, buffer);
      return { ok: true };
    }
    if (await fallbackLocal()) return { ok: true };
    return { ok: false, error: `驱动下载失败：HTTP ${response.status}（${url}）` };
  } catch (error) {
    if (await fallbackLocal()) return { ok: true };
    return { ok: false, error: messageOf(error) };
  }
}

/** 加载驱动模块（先从统一管理目录就绪） */
function loadDriver(kind: DbKind): unknown {
  const cached = driverCache.get(kind);
  if (cached) return cached;
  if (!existsSync(driverPath(kind))) {
    throw new Error(`驱动未安装（${kind}），请先下载驱动`);
  }
  // 动态 require：打包器无法静态分析变量路径，保留运行时加载（必要豁免）
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(driverPath(kind)) as unknown;
  driverCache.set(kind, mod);
  return mod;
}

/** 行数据安全序列化：Date/Buffer 等转为 IPC 可克隆的值 */
function sanitize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
  if (Array.isArray(value)) return value.map(sanitize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitize(v)])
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

function limitRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.length > QUERY_ROW_LIMIT ? rows.slice(0, QUERY_ROW_LIMIT) : rows;
}

async function createConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  if (config.kind === 'mysql') {
    const driver = loadDriver('mysql') as {
      createConnection: (opts: Record<string, unknown>) => Promise<{
        end: () => Promise<void>;
        query: (sql: string, values?: unknown[]) => Promise<unknown>;
      }>;
    };
    const conn = await driver.createConnection({
      ...buildConnectOptions(config),
      connectTimeout: 10_000,
      // 日期列以原生字符串返回（不转 JS Date），避免 ISO 格式被 MySQL 拒绝
      dateStrings: true
    });
    return {
      kind: 'mysql',
      close: () => conn.end(),
      query: async (sql, params) => {
        const [rows, fields] = (await conn.query(sql, params)) as [
          unknown,
          { map: (fn: (f: { name: string }) => string) => string[] } | undefined
        ];
        const fieldNames = fields?.map((f) => f.name) ?? [];
        if (Array.isArray(rows)) {
          const capped = limitRows(rows.map((r) => sanitize(r) as Record<string, unknown>));
          return {
            fields: fieldNames,
            rows: capped,
            rowCount: capped.length
          };
        }
        const header = rows as { affectedRows?: number };
        return { fields: [], rows: [], rowCount: header.affectedRows ?? 0 };
      }
    };
  }

  if (config.kind === 'redis') return createRedisConnection(config);
  if (config.kind === 'mongodb') return createMongoConnection(config);
  if (config.kind === 'es') return createEsConnection(config);
  if (config.kind === 'mssql') return createMssqlConnection(config);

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
    connectionTimeoutMillis: 10_000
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
    close: () => client.end(),
    query: async (sql, params) => {
      const res = await client.query(sql, params);
      const capped = limitRows(res.rows.map((r) => sanitize(r) as Record<string, unknown>));
      return {
        fields: res.fields.map((f) => f.name),
        rows: capped,
        rowCount: capped.length
      };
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
  const clients = new Map<string, { client: RedisInstance }>();
  const getClient = async (db: string): Promise<RedisInstance> => {
    const key = String(Number(db) || 0);
    let entry = clients.get(key);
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
      await client.connect();
      entry = { client };
      clients.set(key, entry);
    }
    return entry.client;
  };
  return {
    kind: 'redis',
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
    query: async (cmd, params) => {
      // context（params[0]）= db 编号；缺省用 0
      const client = await getClient(String(params?.[0] ?? '0'));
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
      const raw = await client.call(name, ...tokens.slice(1));
      return toRows(raw);
    },
    listDatabases: async () => Array.from({ length: 16 }, (_, i) => String(i)),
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
          find: (filter: Record<string, unknown>) => {
            skip: (n: number) => {
              limit: (n: number) => { toArray: () => Promise<Record<string, unknown>[]> };
            };
            limit: (n: number) => { toArray: () => Promise<Record<string, unknown>[]> };
          };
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
      };
    };
    ObjectId: new (id?: string) => unknown;
  };
  const password = resolvePassword(config.password);
  // 仅当用户名非空时才拼认证段：
  // - 避免空用户名 + 密码产生 `:pass@` 无效 URI（驱动抛 MongoParseError）
  // - 避免对无认证服务器（本地 mongo 默认）发送凭据导致 Authentication failed
  // - 服务器开启认证时用户需填写用户名（表单已支持）
  const auth = config.user
    ? `${encodeURIComponent(config.user)}:${encodeURIComponent(password)}@`
    : '';
  const uri = `mongodb://${auth}${config.host}:${config.port}/`;
  const client = new driver.MongoClient(uri, {
    connectTimeoutMS: 10_000,
    serverSelectionTimeoutMS: 10_000
  });
  await client.connect();
  /** 还原 sanitize 后的 _id：{ buffer: '0x…' } 或 24 位 hex 字符串 → ObjectId（否则匹配不到文档） */
  const toBsonId = (filter: Record<string, unknown>): Record<string, unknown> => {
    const id = filter._id;
    if (id && typeof id === 'object') {
      const buffer = (id as { buffer?: unknown }).buffer;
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
    close: () => client.close(),
    query: async (filterJson, params, options) => {
      const [dbName = '', collection = ''] = String(params?.[0] ?? '').split('|');
      if (!dbName || !collection) throw new Error('请选择集合后再查询');
      const filter = filterJson.trim() ? (JSON.parse(filterJson) as Record<string, unknown>) : {};
      // 分页：每页 500，多取 1 条探测是否还有更多
      const offset = options?.offset ?? 0;
      const limit = 500;
      const docs = await client
        .db(dbName)
        .collection(collection)
        .find(filter)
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
          return sanitize(row) as Record<string, unknown>;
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
      await client.db(name).createCollection('init');
    },
    // MongoDB 文档/集合/库写操作：insert / update（整体替换）/ delete / 集合与库管理
    mongoWrite: async (op, dbName, collectionName, payload) => {
      if (op === 'dropDatabase') {
        await client.db(dbName).dropDatabase();
        return { count: 0 };
      }
      if (op === 'createCollection') {
        await client.db(dbName).createCollection(collectionName);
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
        const { filter, doc } = payload as {
          filter: Record<string, unknown>;
          doc: Record<string, unknown>;
        };
        // 整体替换（replaceOne）：编辑时删除的字段真正移除，而不是 $set 合并残留
        const res = await col.replaceOne(toBsonId(filter), doc);
        return { count: res.modifiedCount };
      }
      const res = await col.deleteOne(toBsonId(payload as Record<string, unknown>));
      return { count: res.deletedCount };
    }
  };
}

/**
 * 创建 SQL Server 连接（mssql 驱动）：query 为 SQL 字符串，库与表用系统表列出。
 * 模式与 mysql/pg 一致（loadDriver + 强类型 cast 到具体 driver 形态）。
 */
async function createMssqlConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('mssql') as {
    connect: (cfg: Record<string, unknown>) => Promise<{
      request: () => {
        query: (sqlStr: string) => Promise<{
          recordset?: Record<string, unknown>[];
          rowsAffected?: number[];
        }>;
      };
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
    options: { encrypt: false, trustServerCertificate: true },
    connectionTimeout: 10_000,
    requestTimeout: 30_000
  });
  // 监听连接池异步错误，防主进程崩溃
  pool.on('error', (err: Error) => {
    console.error(`[mssql] 连接池错误（${config.name ?? config.host}）:`, err?.message ?? err);
  });
  return {
    kind: 'mssql',
    close: () => pool.close(),
    query: async (sqlStr) => {
      const result = await pool.request().query(sqlStr);
      // mssql：SELECT 返回 recordset（行集），其他返回 rowsAffected
      if (Array.isArray(result.recordset) && result.recordset.length > 0) {
        const rows = result.recordset as Record<string, unknown>[];
        const keys = new Set<string>();
        rows.forEach((r) => Object.keys(r).forEach((k) => keys.add(k)));
        const capped = limitRows(rows.map((r) => sanitize(r) as Record<string, unknown>));
        return {
          fields: [...keys],
          rows: capped,
          rowCount: capped.length
        };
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
      // 连接池固定 master；切到目标库（括号 / 反斜杠提前 escape 防注入）
      const safe = database.replace(/\]/g, '');
      await pool.request().query(`USE [${safe}]`);
      const r = await pool
        .request()
        .query(
          "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME"
        );
      return ((r.recordset ?? []) as { TABLE_NAME: string }[]).map((x) => x.TABLE_NAME);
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
  await client.ping();
  return {
    kind: 'es',
    close: () => client.close(),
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
      await client.indices.create({ index: name });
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
        const { id, doc } = payload as { id: string; doc: Record<string, unknown> };
        await client.update({ index, id, doc });
        return { count: 1 };
      }
      const { id } = payload as { id: string };
      await client.delete({ index, id });
      return { count: 1 };
    }
  };
}

/** 数据库 IPC 处理器：驱动下载 / 驱动列表 / 测试 / 连接 / 断开 / 查询 */
export function registerDatabaseHandlers(): void {
  ipcMain.handle(IpcChannels.DB_ENSURE_DRIVER, (_event, kind: DbKind) => ensureDriver(kind));

  ipcMain.handle(IpcChannels.DB_LIST_DRIVERS, (): DbKind[] => {
    const installed: DbKind[] = [];
    try {
      const files = readdirSync(driverDir());
      (Object.keys(DRIVER_FILES) as DbKind[]).forEach((kind) => {
        if (files.includes(DRIVER_FILES[kind])) installed.push(kind);
      });
    } catch {
      // 目录不存在视为无已安装驱动
    }
    return installed;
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
          return { ok: true, items: res.rows.map((r) => String(Object.values(r)[0])) };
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
        const res = await conn.query(
          `SELECT schemaname, tablename FROM pg_tables
           WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
           ORDER BY schemaname, tablename`
        );
        // 返回 "schema|table" 形式，前端按 schema 分组展示（兼容旧缓存数据）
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
      await disconnect(config.id);
      try {
        connections.set(config.id, await createConnection(config));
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
    return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64');
  });
  ipcMain.handle(IpcChannels.DB_DECRYPT_SECRET, (event, value: string) => {
    if (!isTrustedSender(event)) return value;
    if (!value.startsWith(ENC_PREFIX)) return value;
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
        } else if (conn.kind === 'mssql') {
          // SQL Server：sys.columns + sys.types 取类型（含长度/精度），
          // sys.extended_properties 取列注释（MS_Description），主键用 sys.indexes
          const safeSchema = (schema || 'dbo').replace(/[[\]]/g, '');
          const safeTable = table.replace(/[[\]]/g, '');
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
             FROM sys.schemas s
             JOIN sys.tables tb ON tb.schema_id = s.schema_id
             JOIN sys.columns c ON c.object_id = tb.object_id
             JOIN sys.types t ON c.user_type_id = t.user_type_id
             LEFT JOIN sys.extended_properties ep
               ON ep.major_id = tb.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
             LEFT JOIN (
               SELECT ic.object_id, ic.column_id, MIN(ic.key_ordinal) AS key_ordinal
               FROM sys.indexes i
               JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
               WHERE i.is_primary_key = 1
               GROUP BY ic.object_id, ic.column_id
             ) pk ON pk.object_id = tb.object_id AND pk.column_id = c.column_id
             WHERE s.name = '${safeSchema}' AND tb.name = '${safeTable}'
             ORDER BY c.column_id`
          );
          rows = res.rows;
        } else {
          const res = await conn.query(
            `SELECT c.column_name AS name, c.data_type AS type,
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
          rows = res.rows;
        }
        const fields: DbFieldInfo[] = rows.map((r) => {
          const isPrimary =
            r['isPrimary'] != null ? Boolean(r['isPrimary']) : String(r['Key'] ?? '') === 'PRI';
          const rawOrder = r['primary_order'] ?? r['__pk_order'];
          const primaryOrder = rawOrder != null && rawOrder !== '' ? Number(rawOrder) : undefined;
          // 自增列判定：PG identity（YES）/ 序列默认值；SQL Server is_identity；MySQL Extra 含 auto_increment
          const isAutoIncrement = Boolean(
            r['is_identity'] === true ||
            r['is_identity'] === 'YES' ||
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
          // SQL Server：表级扩展属性 MS_Description 即表注释
          const safeSchema = (schema || 'dbo').replace(/[[\]]/g, '');
          const safeTable = table.replace(/[[\]]/g, '');
          const res = await conn.query(
            `SELECT CAST(ep.value AS NVARCHAR(MAX)) AS comment
             FROM sys.schemas s
             JOIN sys.tables tb ON tb.schema_id = s.schema_id
             LEFT JOIN sys.extended_properties ep
               ON ep.major_id = tb.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
             WHERE s.name = '${safeSchema}' AND tb.name = '${safeTable}'`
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
          const safeSchema = (schema || 'dbo').replace(/[[\]]/g, '');
          const safeTable = table.replace(/[[\]]/g, '');
          const res = await conn.query(
            `SELECT c.column_name AS name, c.data_type AS type,
                    c.character_maximum_length AS max_len,
                    c.numeric_precision AS precision, c.numeric_scale AS scale,
                    c.is_nullable AS nullable, c.column_default AS [default]
             FROM information_schema.columns c
             WHERE c.table_schema = '${safeSchema}' AND c.table_name = '${safeTable}'
             ORDER BY c.ordinal_position`
          );
          const columns = res.rows.map((r) => ({
            name: String(r['name'] ?? ''),
            type: String(r['type'] ?? ''),
            maxLen: r['max_len'] == null ? null : Number(r['max_len']),
            precision: r['precision'] == null ? null : Number(r['precision']),
            scale: r['scale'] == null ? null : Number(r['scale']),
            nullable: String(r['nullable'] ?? 'YES'),
            default: r['default'] == null ? null : String(r['default'])
          }));
          const lines = columns.map((c) => {
            let type = c.type;
            if (c.maxLen != null) {
              type += c.maxLen === -1 ? '(max)' : `(${c.maxLen})`;
            } else if (c.precision != null) {
              type += `(${c.precision},${c.scale ?? 0})`;
            }
            let line = `  ${quoteIdent('mssql', c.name)} ${type}`;
            if (c.default) line += ` DEFAULT ${c.default}`;
            if (c.nullable === 'NO') line += ' NOT NULL';
            return line;
          });
          return {
            ok: true,
            sql: `CREATE TABLE ${quoteIdent('mssql', safeSchema)}.${quoteIdent('mssql', safeTable)} (\n${lines.join(',\n')}\n);`
          };
        }
        // PostgreSQL：无 SHOW CREATE TABLE，用 information_schema 拼简版 DDL
        const res = await conn.query(
          `SELECT column_name AS name, data_type AS type, is_nullable AS nullable,
                  column_default AS default
           FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2
           ORDER BY ordinal_position`,
          [schema || 'public', table]
        );
        const columns = res.rows.map((r) => ({
          name: String(r['name'] ?? ''),
          type: String(r['type'] ?? ''),
          nullable: String(r['nullable'] ?? 'YES'),
          default: r['default'] == null ? null : String(r['default'])
        }));
        const lines = columns.map((c) => {
          let line = `  "${c.name}" ${c.type}`;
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
}
