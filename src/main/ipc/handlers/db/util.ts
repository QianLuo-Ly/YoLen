import { BrowserWindow, safeStorage } from 'electron';
import { ENC_PREFIX, messageOf } from '@shared/utils';
import {
  IpcChannels,
  MYSQL_SYSTEM_DBS as MYSQL_SYSTEM_DBS_LIST,
  type DbConnectionConfig,
  type DbKind,
  type DbQueryOptions,
  type MongoWriteOp
} from '@shared/types';
import { DB_DRIVERS } from '../../../drivers/registry';
import { loadDriverModule } from '../../../drivers/loader';

/** 解析连接密码：加密存储的值（enc: 前缀）解密为明文，否则原样返回 */
export function resolvePassword(password: string): string {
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
export function friendlyDbError(error: unknown, kind: DbKind): string {
  let msg = messageOf(error);
  // 脱敏：剥离 URL 式凭据（如 mongodb://user:pass@host），避免错误信息泄漏用户名/密码
  msg = msg.replace(/\/\/[^/@\s]+@/g, '//***@');
  // Oracle 特有连接类错误：service name 无法解析（ORA-12505/12514）优先于认证判断
  if (kind === 'oracle' && /ORA-12505|ORA-12514/i.test(msg)) {
    return `连接失败：Service Name 无法解析（${msg}）。请确认「数据库」字段填写的服务名正确（如 XE / ORCLPDB1）`;
  }
  // security_exception / not authorized：Elasticsearch 认证失败时错误 message 即 error.type（如 security_exception）
  if (
    /authentication failed|auth failed|unauthorized|security_exception|not authorized|ORA-01017/i.test(
      msg
    )
  ) {
    if (kind === 'mongodb') {
      return '认证失败：本地 MongoDB 默认无认证，请清空用户名和密码后重试；若服务器开启了认证，请确认用户名/密码正确';
    }
    return `认证失败：请检查用户名/密码是否正确（${kind}）`;
  }
  // ClickHouse：官方 JS 客户端仅支持 HTTP 接口（默认 8123），连接被拒/超时最常见是配了原生 TCP 9000 端口
  if (
    kind === 'clickhouse' &&
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)
  ) {
    return `${msg}（请确认使用 ClickHouse HTTP 端口，默认 8123；原生 TCP 9000 不在驱动支持范围）`;
  }
  // Doris：走 MySQL 协议（FE query 端口 9030），连接被拒/超时最常见是配成 HTTP 管理端口 8030 或 BE 端口
  if (kind === 'doris' && /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)) {
    return `${msg}（请确认使用 Doris FE 查询端口，默认 9030（MySQL 协议）；HTTP 管理端口 8030 不支持数据库连接）`;
  }
  return msg;
}

/** MongoDB 集合/库已存在（NamespaceExists，错误码 48）判定，用于把原生错转成友好提示 */
export function isNamespaceExists(error: unknown): boolean {
  const e = error as { code?: unknown; codeName?: unknown };
  return e?.code === 48 || e?.codeName === 'NamespaceExists';
}

/** Elasticsearch 索引已存在（resource_already_exists_exception）判定 */
export function isEsAlreadyExists(error: unknown): boolean {
  const e = error as { meta?: { body?: { error?: { type?: string } } } };
  return e?.meta?.body?.error?.type === 'resource_already_exists_exception';
}

/**
 * PG 类型串：information_schema 的 data_type 补长度/精度与数组元素类型。
 * character varying → varchar(n)、numeric 补 (precision,scale)、数组列用 udt_name 还原元素类型。
 * 与 mssql 分支（类型 + 长度/精度拼接）语义对齐，避免 DDL/字段表头丢失类型信息。
 */
export function pgColumnType(r: Record<string, unknown>): string {
  const raw = String(r['data_type'] ?? '');
  // 数组列：data_type 恒为 ARRAY，用 udt_name（如 _text / _int4）还原为 text[] / int4[]
  if (raw === 'ARRAY' && r['udt_name']) {
    return `${String(r['udt_name']).replace(/^_/, '')}[]`;
  }
  const base = raw === 'character varying' ? 'varchar' : raw === 'character' ? 'char' : raw;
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
export function mssqlDdlType(r: Record<string, unknown>): string {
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

export interface ActiveConnection {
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
  /**
   * 类型特有：列出库下的表 / 集合 / keys（同上）。
   * Redis 键较多时返回 { items, truncated } 携带截断标记（渲染层树提示仅显示前 N 个 key）。
   */
  listTables?: (database: string) => Promise<string[] | { items: string[]; truncated?: boolean }>;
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
export function toRows(value: unknown): {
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
export const connections = new Map<string, ActiveConnection>();
/** 连接建立中（id → in-flight promise）：并发 connectDb 复用同一建立过程，避免重复建连接泄漏 */
export const connecting = new Map<string, Promise<void>>();

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（DB_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
export function loadDriver(kind: DbKind): unknown {
  return loadDriverModule(DB_DRIVERS[kind]);
}

/** 行数据安全序列化：BigInt/Date/Buffer 等转为 IPC 可克隆的值 */
export function sanitize(value: unknown, transform?: (v: unknown) => unknown): unknown {
  // transform 钩子：类型实例 → 可序列化值（如 Mongo ObjectId → 24 位 hex 字符串），递归处处生效
  if (transform) {
    const t = transform(value);
    if (t !== value) return sanitize(t, transform);
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) {
    // 大 BLOB 截断：0x hex 会使体积翻倍，超限时只保留标记 + 前缀 hex 摘要，杜绝大值全量过 IPC 打爆内存
    if (value.length > CELL_MAX_BYTES) {
      return `[BLOB 已截断: ${value.length} bytes] 0x${value
        .subarray(0, CELL_PREFIX_LEN / 2)
        .toString('hex')}…`;
    }
    return `0x${value.toString('hex')}`;
  }
  if (Array.isArray(value)) return value.map((v) => sanitize(v, transform));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitize(v, transform)])
    );
  }
  if (typeof value === 'string') {
    // 超长文本截断：>64KB 的单元格只保留标记 + 前缀，防 IPC 大包
    // （大值单元格在展示层明确标注已截断，编辑/导出如需原值请用 SQL 单独拉取）
    if (value.length > CELL_MAX_BYTES) {
      const bytes = Buffer.byteLength(value);
      return `[BLOB 已截断: ${bytes} bytes] ${value.slice(0, CELL_PREFIX_LEN)}…`;
    }
    return value;
  }
  return value;
}

export async function disconnect(id: string): Promise<void> {
  const conn = connections.get(id);
  if (conn) {
    connections.delete(id);
    // 连接池变化推送到渲染层：服务端掉线/主动断开后，侧栏状态点实时熄灭（杜绝假活）
    broadcastConnectedIds();
    try {
      await conn.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

/** 广播「已建立连接池」变化到渲染层（连接建立/断开/掉线后调用；负载为当前在线连接 id 列表） */
export function broadcastConnectedIds(): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.DB_CONNECTED_CHANGED, [...connections.keys()]);
  }
}

export function buildConnectOptions(config: DbConnectionConfig) {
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
export const QUERY_ROW_LIMIT = 1000;

/** 单元格序列化上限（字节）：超长 BLOB/文本截断为标记，防大值全量过 IPC 打爆内存 */
const CELL_MAX_BYTES = 64 * 1024;
/** 截断标记中保留的前缀长度：Buffer 保留 CELL_PREFIX_LEN/2 字节的 hex（64 字符），字符串保留 64 字符 */
const CELL_PREFIX_LEN = 64;

/** 查询超时（毫秒）：mysql2 客户端侧上限，对齐 pg statement_timeout / mssql requestTimeout，防挂起占用连接 */
export const QUERY_TIMEOUT_MS = 30_000;

/** MySQL / MariaDB 系统库（SHOW DATABASES 结果中过滤，与 pg/mssql 的系统库过滤一致；来源 shared 单一事实源） */
export const MYSQL_SYSTEM_DBS = new Set<string>(MYSQL_SYSTEM_DBS_LIST);

function limitRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.length > QUERY_ROW_LIMIT ? rows.slice(0, QUERY_ROW_LIMIT) : rows;
}

/**
 * 关系型查询结果归一化：sanitize 序列化 + 行数截断 + 结果组装（mysql/pg/mssql 共用）。
 * fields 由调用方提供（驱动字段名或行键并集）；截断时置 hasMore 供渲染层提示。
 */
export function normalizeRows(
  rows: unknown[],
  fieldNames: string[]
): { fields: string[]; rows: Record<string, unknown>[]; rowCount: number; hasMore?: boolean } {
  const truncated = rows.length > QUERY_ROW_LIMIT;
  const capped = limitRows(rows.map((r) => sanitize(r) as Record<string, unknown>));
  return { fields: fieldNames, rows: capped, rowCount: capped.length, hasMore: truncated };
}
