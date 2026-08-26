import type { DbFieldInfo } from '@shared/types';
import type { ActiveConnection } from '../util';

/**
 * 元数据能力适配器：每个「协议族」实现一套完整的库/表/字段/注释/DDL/建库语义，
 * meta.ts 只做「按 kind 取适配器 → 调用」的薄分发。新增关系型类型 = 新增一个 adapter 文件
 * + 在 index.ts 的 ADAPTERS 登记一行；协议兼容类型（MySQL 协议族）复用现有 adapter。
 *
 * 本文件独立存放（不依赖 index.ts），避免「index ↔ 各 adapter 文件」循环依赖：
 * 循环依赖在 ESM 加载下会导致 BASE_ADAPTER 在部分初始化时展开成空对象，
 * 使 sqlite/oracle/mssql/clickhouse 的驱动级委托方法（listDatabases/listTables 等）丢失。
 */
export interface DbMetaAdapter {
  /** 库列表（Redis=db 编号、ES=索引、MongoDB=库；关系型=数据库/schema） */
  listDatabases(conn: ActiveConnection): Promise<string[]>;
  /** 表/集合/Key 列表；Redis 键较多时可返回 { items, truncated } 携带截断标记 */
  listTables(
    conn: ActiveConnection,
    database: string
  ): Promise<string[] | { items: string[]; truncated?: boolean }>;
  /** schema 列表（无 schema 概念的类型返回空数组） */
  listSchemas(conn: ActiveConnection, database: string): Promise<string[]>;
  /** 字段元数据（非关系型返回空数组） */
  listFields(
    conn: ActiveConnection,
    database: string,
    table: string,
    schema?: string
  ): Promise<DbFieldInfo[]>;
  /** 表注释（无表注释概念返回空串） */
  getTableComment(
    conn: ActiveConnection,
    database: string,
    table: string,
    schema?: string
  ): Promise<string>;
  /** 建表语句（无 DDL 概念返回空串；不支持时抛错） */
  getDdl(conn: ActiveConnection, database: string, table: string, schema?: string): Promise<string>;
  /** 建库（驱动级方法已在连接对象实现时由基类委托；无建库语义的类型抛友好错误） */
  createDatabase(conn: ActiveConnection, name: string): Promise<void>;
}

/**
 * 基类适配器：listDatabases/listTables/createDatabase 委托连接对象的驱动级方法
 * （redis / mongodb / es / sqlite / oracle / mssql / clickhouse 已在各自 conn*.ts 实现），
 * 其余元数据能力（schema/字段/注释/DDL）对非关系型无概念，返回空。
 */
export const BASE_ADAPTER: DbMetaAdapter = {
  listDatabases: async (conn) => {
    if (!conn.listDatabases) throw new Error(`暂不支持列出该类型（${conn.kind}）的数据库`);
    return conn.listDatabases();
  },
  listTables: async (conn, database) => {
    if (!conn.listTables) return [];
    return conn.listTables(database);
  },
  listSchemas: async () => [],
  listFields: async () => [],
  getTableComment: async () => '',
  getDdl: async () => '',
  createDatabase: async (conn, name) => {
    if (!conn.createDatabase) throw new Error(`该类型（${conn.kind}）不支持建库`);
    return conn.createDatabase(name);
  }
};
