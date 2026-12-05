import { quoteIdent } from '@shared/utils';
import {
  DORIS_SYSTEM_DBS,
  MYSQL_SYSTEM_DBS,
  OCEANBASE_SYSTEM_DBS,
  TIDB_SYSTEM_DBS,
  type DbKind
} from '@shared/types';
import type { DbMetaAdapter } from './base';
import { normalizeFieldRows } from './dialect';

/**
 * MySQL 协议族适配器（mysql / mariadb / doris / tidb / oceanbase）：
 * 五者协议兼容、共用 mysql2 驱动，元数据语义一致；仅系统库集合（各家内置库不同）
 * 与 Unique Key 主键标记（Doris Key=UNI）不同。
 * 本文件与 adapters/ 其余文件均不依赖 electron（纯逻辑 + 连接对象调用），可被 vitest 直接单测。
 */

/** 系统库名匹配一律小写归一（MySQL 侧恒小写，Doris/TiDB 的 SHOW DATABASES 返回大写变体） */
const lower = (names: readonly string[]): ReadonlySet<string> =>
  new Set(names.map((n) => n.toLowerCase()));

/** MySQL / MariaDB 系统库集合（shared 单一事实源；系统库名恒为小写，匹配时对名称做小写归一） */
const MYSQL_SYS_LOWER = lower(MYSQL_SYSTEM_DBS);

/**
 * kind → 系统库集合（过滤用；模块级复用，避免每请求重建 Set）。
 * 未列出的协议族成员回落 MySQL 四件套——MariaDB 与 MySQL 系统库一致，无需单列。
 */
const SYSTEM_DBS: Partial<Record<DbKind, ReadonlySet<string>>> = {
  doris: lower(DORIS_SYSTEM_DBS),
  tidb: lower(TIDB_SYSTEM_DBS),
  oceanbase: lower(OCEANBASE_SYSTEM_DBS)
};

export const mysqlFamilyAdapter: DbMetaAdapter = {
  async listDatabases(conn) {
    const res = await conn.query('SHOW DATABASES');
    // 过滤系统库（MySQL 系：information_schema/mysql/performance_schema/sys；
    // Doris 另有 __internal_schema；TiDB 额外 METRICS_SCHEMA/INSPECTION_SCHEMA；
    // OceanBase 额外 oceanbase/__recyclebin）；大小写不敏感匹配
    const sysDbs = SYSTEM_DBS[conn.kind] ?? MYSQL_SYS_LOWER;
    return res.rows
      .map((r) => String(Object.values(r)[0]))
      .filter((name) => !sysDbs.has(name.toLowerCase()));
  },

  async listTables(conn, database) {
    const res = await conn.query(`SHOW TABLES FROM ${quoteIdent(conn.kind, database)}`);
    const items = res.rows.map((r) => String(Object.values(r)[0]));
    // SHOW TABLES 经 conn.query 归一化，超过 QUERY_ROW_LIMIT(1000) 行会置 hasMore；
    // 必须透传 truncated，否则单库超 1000 表时侧栏静默少显示、用户误以为是全集（与 Redis 键列表同一约定）
    return res.hasMore ? { items, truncated: true } : items;
  },

  async listSchemas() {
    // MySQL 无 schema 概念
    return [];
  },

  async listFields(conn, database, table) {
    const res = await conn.query(
      `SHOW FULL COLUMNS FROM ${quoteIdent('mysql', database)}.${quoteIdent('mysql', table)}`
    );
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
    const rows = res.rows.map((r) => {
      const col = String(r['Field'] ?? '');
      const isPk = String(r['Key'] ?? '') === 'PRI';
      return {
        ...r,
        __pk_order: isPk ? pkOrder.get(col) : undefined,
        // SHOW FULL COLUMNS 的 Extra 列：含 auto_increment 即自增列
        __auto_inc: String(r['Extra'] ?? '').includes('auto_increment')
      };
    });
    return normalizeFieldRows(conn.kind, rows);
  },

  async getTableComment(conn, database, table) {
    const res = await conn.query(
      `SELECT TABLE_COMMENT AS comment FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [database, table]
    );
    return String(res.rows[0]?.['comment'] ?? '');
  },

  async getDdl(conn, database, table) {
    const res = await conn.query(
      `SHOW CREATE TABLE ${quoteIdent(conn.kind, database)}.${quoteIdent(conn.kind, table)}`
    );
    const create = res.rows[0]?.['Create Table'] ?? res.rows[0]?.['Create View'];
    if (typeof create !== 'string') {
      throw new Error('未获取到建表语句');
    }
    return `${create};`;
  },

  async createDatabase(conn, name) {
    await conn.query(`CREATE DATABASE ${quoteIdent(conn.kind, name)}`);
  }
};
