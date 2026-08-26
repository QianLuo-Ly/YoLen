import type { DbConnectionConfig } from '@shared/types';
import {
  buildConnectOptions,
  disconnect,
  loadDriver,
  normalizeRows,
  QUERY_TIMEOUT_MS,
  type ActiveConnection
} from './util';
import { createEsConnection } from './connEs';
import { createMongoConnection } from './connMongo';
import { createMssqlConnection } from './connMssql';
import { createRedisConnection } from './connRedis';
import { createClickhouseConnection } from './connClickhouse';
import { createSqliteConnection } from './connSqlite';
import { createOracleConnection } from './connOracle';

export async function createConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  // MariaDB 协议与 MySQL 兼容，复用 mysql2 连接逻辑
  if (config.kind === 'mysql' || config.kind === 'mariadb') {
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
      bigNumberStrings: true,
      // SSL：配置开启后启用（自签名证书也放行，兼容云端强制 SSL 的 MySQL/MariaDB 实例）
      ...(config.ssl ? { ssl: { rejectUnauthorized: false } } : {})
    });
    // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    // （mysql2 建连时校验 ssl 选项；重建后返回对象的 ssl 字段供幂等比较）
    // 服务端断连等异步错误必须监听，否则 mysql2 抛 uncaughtException 崩溃主进程（与 pg/redis 一致）
    conn.on('error', (err: Error) => {
      console.error(`[mysql] 连接错误（${config.name ?? config.host}）:`, err?.message ?? err);
      // 连接已失效：从池中移除（残留 closed 连接会让后续查询反复失败；下次操作走 connectDb 幂等重建）
      void disconnect(config.id);
    });
    return {
      kind: config.kind,
      host: config.host,
      port: config.port,
      user: config.user,
      // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
      ssl: Boolean(config.ssl),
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
  if (config.kind === 'clickhouse') return createClickhouseConnection(config);
  if (config.kind === 'sqlite') return createSqliteConnection(config);
  if (config.kind === 'oracle') return createOracleConnection(config);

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
      // 连接已失效：从池中移除（与 MySQL 对齐；残留死连接会让后续查询反复失败，
      // 下次操作走 connectDb 的 ping 活性探测 → 自动重建）
      void disconnect(config.id);
    }
  );
  await client.connect();
  // 查询超时保护：单条查询 30s 上限，防挂起阻塞该连接后续所有操作
  try {
    await client.query("SET statement_timeout = '30s'");
  } catch {
    // 设置失败不阻断（部分环境不允许 SET）
  }
  // 查询串行队列：pg Client 单连接并发 query 会触发弃用警告（pg@9 起抛错），
  // 前一个查询失败不阻断队列（错误由调用方捕获），保证后续任务照常执行
  let queryChain: Promise<unknown> = Promise.resolve();
  const runSerial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queryChain.then(task);
    queryChain = next.catch(() => undefined);
    return next;
  };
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
    // pg Client 单连接不支持并发 query（pg@8 弃用警告、pg@9 起抛错）：串行化保证同一连接上一次一个查询
    ping: async () => {
      await runSerial(() => client.query('SELECT 1'));
    },
    query: async (sql, params) => {
      const res = await runSerial(() => client.query(sql, params));
      return normalizeRows(
        res.rows,
        res.fields.map((f) => f.name)
      );
    }
  };
}
