import type { DbConnectionConfig } from '@shared/types';
import { loadDriver, resolvePassword, type ActiveConnection } from './util';
import { normalizeRows, sanitize } from './serialize';

/**
 * Oracle 连接（oracledb@6 thin 模式）。
 *
 * thin 模式（oracledb 6.x 默认）为纯 JS 实现，无需 Oracle Instant Client；
 * 与其余关系型一致：query 为 SQL 字符串，schema 用 ALL_* 系统视图列出。
 *
 * 与 mysql/pg 的差异：
 * - 连接串为 host:port/service_name（config.databases[0] 作为 service name，缺省用连接用户名）；
 * - schema 即用户：listDatabases 返回当前用户可见的 schema（ALL_USERS），
 *   listTables 按 owner 过滤返回纯表名（树中 schema 即「库」层，与 PG 的 db→schema 不同）；
 * - 参数绑定用 :1 / :2 位置占位符（oracledb execute 的 binds 数组）；
 * - CLOB 列以字符串返回（fetchAsString 声明），避免 LOB 句柄无法序列化；
 * - 标识符用双引号（quoteIdent 默认分支），表名/列名大小写敏感；
 * - 分页用 OFFSET ... ROWS FETCH NEXT ... ROWS ONLY（Oracle 12c+）；
 * - 已知限制：NUMBER 列默认返回 JS number，精度 > 15 位（如雪花 ID）会丢精度，
 *   与主流工具（DataGrip/DBeaver）一致，暂不做全局字符串化（会拖累正常数字列展示）。
 */
interface OracleExecuteResult {
  rows?: unknown[];
  metaData?: Array<{ name: string }>;
  rowsAffected?: number;
}

interface OracleConnection {
  execute: (
    sql: string,
    binds?: unknown[],
    options?: { outFormat?: number }
  ) => Promise<OracleExecuteResult>;
  /** 打断当前服务端调用（oracledb 原生 break，连接保持可用） */
  break: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createOracleConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  const driver = loadDriver('oracle') as {
    getConnection: (opts: Record<string, unknown>) => Promise<OracleConnection>;
    OUT_FORMAT_OBJECT: number;
    // 声明 CLOB 以字符串返回（LOB 句柄无法跨 IPC 序列化）
    CLOB: number;
  };
  const password = config.password ? resolvePassword(config.password) : undefined;
  // service name 取 config.databases[0]（表单「数据库」字段）；缺省用连接用户名（同名 schema 最常见）
  //（databases 允许缺省，validate.ts 有意放行——这里必须判数组，否则直接 TypeError 抢掉下面的友好报错）
  const service =
    (Array.isArray(config.databases) ? config.databases[0] : undefined)?.trim() ||
    config.user?.trim();
  if (!service) {
    throw new Error('Oracle 连接缺少 service name（请在「数据库」字段填写，如 XE / ORCLPDB1）');
  }
  // SSL（thin 模式）：connectString 追加 ?ssl=true（Oracle 云端实例强制 TLS 时开启，自签名放行）
  const connectString = `${config.host}:${config.port}/${service}${config.ssl ? '?ssl=true' : ''}`;
  const conn = await driver.getConnection({
    user: config.user,
    password,
    connectString,
    // CLOB 转字符串（thin 模式 LOB 默认返回句柄，无法序列化到 IPC）
    fetchAsString: [driver.CLOB],
    // 连接超时 10s（对齐 mysql/pg/mssql；thin 模式单连接无池）
    connectTimeout: 10_000
  });

  return {
    kind: 'oracle',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录 SSL 与 service name：编辑连接后幂等比较发现差异 → 断开重建
    ssl: Boolean(config.ssl),
    database: service,
    close: () => conn.close(),
    ping: async () => {
      await conn.execute('SELECT 1 FROM dual');
    },
    query: async (sql, params) => {
      // outFormat 必须为 OBJECT：oracledb 默认 OUT_FORMAT_ARRAY（每行为数组），
      // normalizeRows 期望对象数组（row[field] 按列名取），否则查询结果全部取不到值
      const res = await conn.execute(sql, (params ?? []) as unknown[], {
        outFormat: driver.OUT_FORMAT_OBJECT
      });
      // 结果集语句：metaData 提供列名
      if (Array.isArray(res.rows)) {
        const fields = (res.metaData ?? []).map((m) => m.name);
        // 行数上限（与关系型一致）：sanitize 后截断并标记 hasMore
        return normalizeRows(res.rows, fields);
      }
      // DML/DDL：rowsAffected 为受影响行数
      return { fields: [], rows: [], rowCount: res.rowsAffected ?? 0 };
    },
    /** 取消当前查询：Oracle 原生 break，打断当前服务端调用且连接保持可用 */
    cancelQuery: async () => {
      await conn.break();
    },
    listDatabases: async () => {
      // schema 列表（ALL_USERS 对所有用户可见）；系统用户过滤，与 mysql/pg 系统对象一致
      const res = await conn.execute(
        "SELECT username FROM all_users WHERE username NOT IN ('SYS','SYSTEM','OUTLN','DBSNMP') ORDER BY username",
        [], // oracledb 6 binds 必须显式传数组：传 undefined 会 NJS-005 (invalid value for parameter 2)
        { outFormat: driver.OUT_FORMAT_OBJECT }
      );
      const rows = sanitize(res.rows ?? []) as Array<Record<string, unknown>>;
      return rows.map((r) => String(Object.values(r)[0] ?? '')).filter(Boolean);
    },
    listTables: async (owner) => {
      // 当前 owner 的表 + 视图（ALL_TABLES/ALL_VIEWS 按 owner 过滤）；返回纯表名
      const ownerUp = owner.toUpperCase();
      const res = await conn.execute(
        `SELECT table_name AS name FROM all_tables WHERE owner = :1
         UNION ALL
         SELECT view_name AS name FROM all_views WHERE owner = :2
         ORDER BY name`,
        // oracledb 位置绑定按出现次数计数（非按编号去重）：两处占位符必须给两个值
        [ownerUp, ownerUp],
        { outFormat: driver.OUT_FORMAT_OBJECT }
      );
      const rows = sanitize(res.rows ?? []) as Array<Record<string, unknown>>;
      return rows.map((r) => String(Object.values(r)[0] ?? '')).filter(Boolean);
    }
  };
}
