import type { DbKind } from '@shared/types';
import { mysqlFamilyAdapter } from './mysqlFamily';
import { postgresAdapter } from './postgres';
import { oracleAdapter } from './oracle';
import { dmAdapter } from './dm';
import { mssqlAdapter } from './mssql';
import { clickhouseAdapter } from './clickhouse';
import { influxdbAdapter } from './influxdb';
import { sqliteAdapter } from './sqlite';
import { BASE_ADAPTER, type DbMetaAdapter } from './base';

/**
 * 元数据能力适配器注册：kind → 适配器映射与查询入口。
 * 接口与基类在 base.ts（独立存放避免循环依赖），各协议族实现见同目录文件。
 */
export { BASE_ADAPTER, type DbMetaAdapter } from './base';

// —— 非关系型：全部走基类委托（驱动级方法已实现），仅覆写无建库语义的类型 ——

/** Redis：db 编号为内置概念，无显式建库（弹窗展示提示） */
const redisAdapter: DbMetaAdapter = {
  ...BASE_ADAPTER,
  createDatabase: async () => {
    throw new Error('Redis 使用内置 db 编号（0-15），无需创建数据库');
  }
};

/** MongoDB：建库即隐式（建集合时自动创建），走驱动级 createDatabase */
const mongodbAdapter: DbMetaAdapter = { ...BASE_ADAPTER };

/** Elasticsearch：索引即库（listTables 无二级对象返回空），建索引走驱动级 createDatabase */
const esAdapter: DbMetaAdapter = { ...BASE_ADAPTER };

/** kind → 适配器映射（Record 约束：新增 DbKind 漏登记时编译期报错） */
const ADAPTERS: Record<DbKind, DbMetaAdapter> = {
  mysql: mysqlFamilyAdapter,
  mariadb: mysqlFamilyAdapter,
  doris: mysqlFamilyAdapter,
  tidb: mysqlFamilyAdapter,
  oceanbase: mysqlFamilyAdapter,
  postgres: postgresAdapter,
  oracle: oracleAdapter,
  dm: dmAdapter,
  mssql: mssqlAdapter,
  clickhouse: clickhouseAdapter,
  influxdb: influxdbAdapter,
  sqlite: sqliteAdapter,
  redis: redisAdapter,
  mongodb: mongodbAdapter,
  es: esAdapter
};

/** 按类型取元数据适配器（防御性回退 MySQL：与 dbKindMeta 未匹配回退语义一致） */
export function adapterFor(kind: DbKind): DbMetaAdapter {
  return ADAPTERS[kind] ?? ADAPTERS.mysql;
}
