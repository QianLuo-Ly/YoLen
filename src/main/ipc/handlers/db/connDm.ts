import type { DbConnectionConfig } from '@shared/types';
import { quoteIdent } from '@shared/utils';
import {
  loadDriver,
  QUERY_TIMEOUT_MS,
  resolvePassword,
  withTimeout,
  type ActiveConnection
} from './util';
import { normalizeRows, QUERY_ROW_LIMIT } from './serialize';

/**
 * 职责：达梦 DM8 连接（官方 dmdb 驱动，纯 JS，无原生绑定、不依赖本机达梦客户端）。
 *
 * 与其余类型的差异（均为实测结论，勿凭 Oracle 经验类推）：
 * - 参数占位符是 `?`（Oracle 风格 `:1` 不适用），主进程侧由 importSql 的 dm 分支生成；
 * - **CLOB / BLOB 默认返回 LOB 句柄对象**（内部有循环引用，过不了 IPC 的结构化克隆，
 *   还会把 sanitize 的递归带进死循环）。必须进程级设置 fetchAsString / fetchAsBuffer，
 *   dmdb 的这两个开关是**模块级全局**、不是连接级，故在建连时统一设一次；
 * - 结果用 `OUT_FORMAT_OBJECT` 取对象行，与 Oracle 链路同范式：实测驱动会把**重名列自动**
 *   改名为 `X` / `X_1`（两份值都在），列名问题在驱动侧就解决了，无需自行 zip 数组行；
 * - 事务语义与 MySQL 一致：默认 autoCommit 开启，但显式 `START TRANSACTION` 会开启显式事务
 *   直到 COMMIT / ROLLBACK（实测回滚生效），因此导入沿用 mysql 协议族那套文本事务语句；
 * - **没有取消查询的能力**：dmdb 未暴露 cancel / abort / break，也没有可供另开连接击杀的会话
 *   标识。故 dm 不进 CANCELABLE_DB_KINDS（见 shared/types/db.ts 的说明），界面不显示取消按钮。
 */

interface DmResult {
  rows?: unknown;
  metaData?: unknown;
  /** DML / DDL 时为受影响行数；SELECT 时为 undefined */
  rowsAffected?: number;
  /** 一次下发多条语句时，各语句的结果集（控制台按分号逐条下发，这里只是兜底） */
  implicitResults?: unknown[];
}

interface DmConnection {
  execute: (sql: string, binds?: unknown[], options?: Record<string, unknown>) => Promise<DmResult>;
  close: () => Promise<void>;
}

interface DmDriver {
  getConnection: (attrs: Record<string, unknown>) => Promise<DmConnection>;
  CLOB: number;
  BLOB: number;
  /** 日期/时间类型的公共类型码（DM 把 TIMESTAMP 也归到 DATE，实测 2014） */
  DATE: number;
  OUT_FORMAT_OBJECT: number;
  /** 模块级全局：这些类型的结果列按字符串返回（进程内所有连接共用） */
  fetchAsString: number[];
  /** 模块级全局：这些类型的结果列按 Buffer 返回 */
  fetchAsBuffer: number[];
}

/**
 * 挑出要展示的结果集。达梦的返回形态（实测）：
 * - 单条 SELECT：`{ rows: 对象行[], metaData: [{ name }] }`
 * - DML / DDL：`{ rows: undefined, rowsAffected: n }` —— 没有任何结果集
 * - 一次下发多条语句：`{ implicitResults: [对象行[], ...], metaData: [[{name}], ...] }`，取最后一组
 */
function pickResultSet(
  res: DmResult
): { rows: Record<string, unknown>[]; fields: string[] } | null {
  let rows = res.rows;
  let meta = res.metaData;
  if (!Array.isArray(rows)) {
    const implicit = res.implicitResults;
    if (!Array.isArray(implicit) || implicit.length === 0) return null;
    const last = implicit.length - 1;
    rows = implicit[last];
    meta = Array.isArray(res.metaData) ? (res.metaData as unknown[])[last] : undefined;
  }
  if (!Array.isArray(rows)) return null;
  // 单结果集时 metaData 是列数组；多结果集时是「列数组的数组」，按结构判型
  const flatMeta = Array.isArray(meta) && !Array.isArray((meta as unknown[])[0]);
  const fields = flatMeta
    ? (meta as Array<{ name?: string }>).map((m) => String(m?.name ?? ''))
    : [];
  return {
    rows: rows as Record<string, unknown>[],
    // 兜底：拿不到列名（多结果集越界等）时用行对象的键，别让表头整片空白
    fields: fields.length ? fields : Object.keys((rows[0] as Record<string, unknown>) ?? {})
  };
}

export async function createDmConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('dm') as DmDriver;
  // CLOB → string、BLOB → Buffer：必须在任何 execute 之前设好（模块级全局，重复赋值无副作用）。
  // 日期/时间一并按字符串返回：驱动默认给 JS Date，经 IPC 序列化成 UTC ISO 串，
  // 「2026-12-10」会显示成「2026-12-09T16:00:00.000Z」（差 8 小时且形状不认识），
  // 行内编辑回写时还得再解析一次。取服务器原样格式最省事，也与 MySQL 的 dateStrings 对齐。
  driver.fetchAsString = [driver.CLOB, driver.DATE];
  driver.fetchAsBuffer = [driver.BLOB];

  const conn = await driver.getConnection({
    user: config.user,
    password: config.password ? resolvePassword(config.password) : '',
    // 达梦连接串格式 host:port（服务名形式仅集群/多实例部署需要，普通单实例不适用）
    connectString: `${config.host}:${config.port}`,
    appName: 'YoLen',
    // 连接超时 10s（对齐 mysql/pg/oracle）
    connectTimeout: 10_000
  });

  // 默认模式（连接表单「模式」字段）：登录后再切，不放进连接属性——
  // 连接属性 schema 写错会让整个连接失败且提示晦涩，单独下发 SET SCHEMA 失败至少能明确指出
  const defaultSchema = (Array.isArray(config.databases) ? config.databases[0] : '')?.trim();
  if (defaultSchema) {
    try {
      await conn.execute(`SET SCHEMA ${quoteIdent('dm', defaultSchema)}`);
    } catch (error) {
      await conn.close().catch(() => undefined);
      throw new Error(
        `切换到模式 ${defaultSchema} 失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  return {
    kind: 'dm',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录默认模式：编辑连接后幂等比较发现换了模式 → 断开重建（否则会话仍停在旧模式）
    database: defaultSchema || undefined,
    close: () => conn.close(),
    ping: async () => {
      // dmdb execute 无原生超时参数，与其余无超时驱动一致加 30s 竞态兜底
      await withTimeout(conn.execute('SELECT 1 FROM dual'), QUERY_TIMEOUT_MS, '达梦活性探测');
    },
    query: async (sql, params) => {
      const res = await conn.execute(sql, (params ?? []) as unknown[], {
        // 多取 1 行用于判定「还有更多」：normalizeRows 按 QUERY_ROW_LIMIT 截断并置 hasMore，
        // 这样既拿到准确的截断标记，也不必把整张大表先缓冲进内存（达梦侧按 maxRows 就地停取）
        maxRows: QUERY_ROW_LIMIT + 1,
        outFormat: driver.OUT_FORMAT_OBJECT
      });
      const picked = pickResultSet(res);
      if (!picked) {
        // DML / DDL：rowsAffected 为受影响行数（SELECT 时为 undefined）
        return { fields: [], rows: [], rowCount: res.rowsAffected ?? 0 };
      }
      return normalizeRows(picked.rows, picked.fields);
    }
  };
}
