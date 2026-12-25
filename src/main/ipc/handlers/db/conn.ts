import { isMysqlFamily, type DbConnectionConfig } from '@shared/types';
import { assertNever } from '@shared/utils';
import { credentialFingerprintOf, type ActiveConnection } from './util';
import { applySshTunnel } from './tunnel';
import { createClickhouseConnection } from './connClickhouse';
import { createDmConnection } from './connDm';
import { createEsConnection } from './connEs';
import { createInfluxConnection } from './connInflux';
import { createMongoConnection } from './connMongo';
import { createMssqlConnection } from './connMssql';
import { createMysqlConnection } from './connMysql';
import { createOracleConnection } from './connOracle';
import { createPostgresConnection } from './connPostgres';
import { createRedisConnection } from './connRedis';
import { createSqliteConnection } from './connSqlite';

/**
 * 按类型建连分发器：各类型族的连接逻辑独立成文件（connMysql / connPostgres / connMssql …），
 * 本文件只做 kind → 实现的映射。新增类型时：
 * - 协议兼容（复用现有链路）：在 connMysql.ts 的 isMysqlFamily 集合中登记即可；
 * - 全新类型：新建 connXxx.ts + 在此补一行分发。
 *
 * **SSH 隧道统一入口**：配置带 sshConnId 时，先在本机建立到真实 host:port 的本地转发，
 * 把 config 的 host/port 改写为 127.0.0.1 / 转发端口后再分发——这样 mongodb / oracledb / mssql
 * 等不支持自定义 socket 的驱动也能透明走隧道（见 tunnel.ts）。隧道句柄挂在 close() 上，
 * 建连失败时立即回收，避免泄漏一个本地监听端口。
 */
export async function createConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const tunnel = await applySshTunnel(config);
  const credentialFingerprint = credentialFingerprintOf(config);
  try {
    const conn = await dispatch(tunnel.config);
    // 统一注入凭据摘要：各 connXxx.ts 不必各自计算，避免漏填导致改密后仍复用旧连接
    conn.credentialFingerprint = credentialFingerprint;
    if (!tunnel.close) return conn;
    // 隧道连接：把快照字段还原为「用户配置的真实 host/port + sshConnId」——
    // 驱动拿到的是改写后的 127.0.0.1/随机端口，若不还原，DB_CONNECT 的幂等比较会因地址不同而每次重建。
    conn.host = config.host;
    conn.port = config.port;
    conn.sshConnId = tunnel.sshConnId;
    // 生命周期归属：先关驱动连接（排空 TCP/回滚事务），再关隧道（否则转发先断会打断正在收尾的连接）
    const closeConnection = conn.close;
    conn.close = async () => {
      try {
        await closeConnection();
      } finally {
        await tunnel.close?.();
      }
    };
    return conn;
  } catch (error) {
    // 建连失败必须关闭已建立的隧道，否则会泄漏一个监听端口
    await tunnel.close?.().catch(() => undefined);
    throw error;
  }
}

/** kind → 连接实现的分发（隧道改写后的配置在此进入各驱动） */
function dispatch(config: DbConnectionConfig): Promise<ActiveConnection> {
  if (isMysqlFamily(config.kind)) return createMysqlConnection(config);
  if (config.kind === 'postgres') return createPostgresConnection(config);
  if (config.kind === 'redis') return createRedisConnection(config);
  if (config.kind === 'mongodb') return createMongoConnection(config);
  if (config.kind === 'es') return createEsConnection(config);
  if (config.kind === 'mssql') return createMssqlConnection(config);
  if (config.kind === 'clickhouse') return createClickhouseConnection(config);
  if (config.kind === 'influxdb') return createInfluxConnection(config);
  if (config.kind === 'sqlite') return createSqliteConnection(config);
  if (config.kind === 'oracle') return createOracleConnection(config);
  if (config.kind === 'dm') return createDmConnection(config);
  // 穷尽性兜底：新增 DbKind 类型而未在此分发时编译期报错（isMysqlFamily 为类型守卫，
  // 走完上方全部分支后此处收窄为 never；到达即分支判断与类型定义脱节）
  return assertNever(config.kind, `不支持的数据库类型：${config.kind}`);
}
