import { isMysqlFamily, type DbConnectionConfig } from '@shared/types';
import { assertNever } from '@shared/utils';
import type { ActiveConnection } from './util';
import { createClickhouseConnection } from './connClickhouse';
import { createEsConnection } from './connEs';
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
 */
export async function createConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  if (isMysqlFamily(config.kind)) return createMysqlConnection(config);
  if (config.kind === 'postgres') return createPostgresConnection(config);
  if (config.kind === 'redis') return createRedisConnection(config);
  if (config.kind === 'mongodb') return createMongoConnection(config);
  if (config.kind === 'es') return createEsConnection(config);
  if (config.kind === 'mssql') return createMssqlConnection(config);
  if (config.kind === 'clickhouse') return createClickhouseConnection(config);
  if (config.kind === 'sqlite') return createSqliteConnection(config);
  if (config.kind === 'oracle') return createOracleConnection(config);
  // 穷尽性兜底：新增 DbKind 类型而未在此分发时编译期报错（isMysqlFamily 为类型守卫，
  // 走完上方全部分支后此处收窄为 never；到达即分支判断与类型定义脱节）
  return assertNever(config.kind, `不支持的数据库类型：${config.kind}`);
}
