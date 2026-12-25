import { createHash } from 'node:crypto';
import {
  DB_TLS_CERT_KINDS,
  IpcChannels,
  type DbConnectionConfig,
  type DbKind,
  type DbQueryOptions,
  type MongoWriteOp
} from '@shared/types';
import { DB_DRIVERS } from '../../../drivers/registry';
import { loadDriverModule } from '../../../drivers/loader';
import { broadcastToAll } from '../../lifecycle';
import { resolveSecret } from '../../secret';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../security/tls';
import { createConnectionOwnerRegistry } from '../../connectionOwners';

/**
 * 该连接配置的 TLS 摘要（连接池幂等比较用）。
 * 支持自定义证书的类型取自共享能力清单 DB_TLS_CERT_KINDS（渲染层表单展示同源，
 * 否则会出现「表单能填、主进程不生效」的静默失效）；不支持的证书类型返回空串。
 */
export function dbTlsFingerprint(config: DbConnectionConfig): string {
  if (!DB_TLS_CERT_KINDS.has(config.kind)) return '';
  return tlsOptionsFingerprint(resolveTlsOptions(config, config.ssl));
}

/**
 * 连接凭据摘要（主进程内 sha256，只存摘要不存明文）：解密后的密码/token 与 mTLS 客户端私钥。
 * 用于 DB_CONNECT 幂等比较，改密或换私钥后必须重建连接，否则旧连接继续用旧凭据。
 */
export function credentialFingerprintOf(config: DbConnectionConfig): string {
  const password = config.password ? resolveSecret(config.password) : '';
  const clientKey =
    config.ssl && typeof config.tlsClientKey === 'string' && config.tlsClientKey.trim()
      ? resolveSecret(config.tlsClientKey)
      : '';
  return createHash('sha256')
    .update(password, 'utf8')
    .update('\0')
    .update(clientKey, 'utf8')
    .digest('hex');
}

/**
 * 给无原生超时参数的异步调用加超时竞态兜底（超时后 reject，不取消底层调用）。
 * @param promise 待保护的操作
 * @param timeoutMs 超时毫秒数（正数）
 * @param label 超时报错中的操作名
 * @returns 原操作的结算值；超时则抛「<label>超时（<timeoutMs>ms）」
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${timeoutMs}ms）`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * 数据库连接生命周期工具：连接池 / 密码解密 / 断开 / 广播 / 驱动加载。
 * 纯函数已拆出：错误脱敏与类型提示在 errors.ts，结果序列化与归一化在 serialize.ts。
 */

/** 解析连接密码：加密存储的值（`enc:` 前缀）在主进程内解密，绝不把密文当密码发给驱动。
 *  实现与其他模块共用 src/main/ipc/secret.ts（此前 db / mq / ssh 三份实现已出现漂移） */
export const resolvePassword = resolveSecret;

/** 查询期取消钩子：query 实现经此注册「本次查询专属」的中断回调（ops.ts 传入） */
export interface DbQueryCancelHooks {
  registerCancel: (cancel: () => void | Promise<void>) => void;
}

export interface ActiveConnection {
  kind: DbKind;
  /** 连接配置快照（幂等重连比较用） */
  host?: string;
  port?: number;
  user?: string;
  /**
   * 主连接绑定的默认库（PostgreSQL 以此为主库，其余库由连接层按需另开辅助连接；
   * 也用于 DB_CONNECT 的幂等比较，判断配置是否换了库）。
   */
  database?: string;
  /**
   * 建连所用 SSH 隧道连接 id（未走隧道时为空）。
   * 幂等重连比较用：用户改了隧道选择后必须重建连接，否则会继续复用旧隧道地址。
   * 注意 host/port 快照存的是**用户配置的真实值**（非改写后的 127.0.0.1/转发端口），
   * 由 conn.ts 在应用隧道后还原，保证 DB_CONNECT 比较语义一致。
   */
  sshConnId?: string;
  /** 是否启用 SSL（PostgreSQL 建连时生效；编辑连接后幂等比较用） */
  ssl?: boolean;
  /**
   * TLS 配置摘要（tlsOptionsFingerprint；不含明文证书）。
   * 校验策略或证书变更后同样必须重建连接，否则旧连接会继续按旧策略工作——
   * 用户「改了 CA 却仍报证书错误」正是这类静默不一致的典型症状。
   */
  tlsFingerprint?: string;
  /** 凭据摘要（credentialFingerprintOf；不含明文），由 conn.ts 统一注入，用于 DB_CONNECT 幂等比较 */
  credentialFingerprint?: string;
  close: () => Promise<void>;
  /** 活性探测：重连/复用前验证连接真实可用（未实现则视为可用） */
  ping?: () => Promise<void>;
  /**
   * 连接级查询中断（语句击杀型：mysql KILL QUERY / pg_cancel_backend / oracle break）。
   * 这类中断只能打掉**服务端当前正在执行的语句**（即注册表队首），无法按发起方精确定位；
   * ops.ts 仅对队首条目下发本方法，非队首（驱动内部排队中）不下发，避免误杀。
   *
   * 支持**请求级**中断的驱动（clickhouse/es/influxdb/mongodb/mssql）不实现本方法，
   * 改在 query 内经 DbQueryCancelHooks 注册「本次查询专属」的取消回调——
   * 并发查询各自持有取消句柄，取消按发起方精确定位。
   *
   * 两者都未提供 = 该类型不支持中断（Redis 无单命令撤销，
   * 见 shared 的 CANCELABLE_DB_KINDS）；取消请求时返回明确提示而非静默失败。
   *
   * SQLite 用**请求级**通道：注册的回调会终止承载该查询的 worker 线程
   * （同步 WASM 无语句级中断手段），连接随之失效、需重连。
   */
  cancelQuery?: () => void | Promise<void>;
  query: (
    sql: string,
    params?: unknown[],
    options?: DbQueryOptions,
    /** 查询期取消钩子：per-query 取消注册（ops.ts 传入，连接级驱动可忽略） */
    cancelHooks?: DbQueryCancelHooks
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
  /**
   * 类型特有：释放某库的跨库连接（仅 PostgreSQL 实现）。
   * 多选库后每条浏览过的库都挂着一条辅助连接，删库前必须先释放，
   * 否则服务端报「database is being accessed by other users」。其余类型无此概念。
   */
  releaseDatabase?: (database: string) => Promise<void>;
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
  /**
   * 类型特有：开启**连接级绑定**的真实事务（mssql / sqlite 实现）。
   *
   * 为什么需要：mssql 的 conn.query 走 pool.request()，每次从池里取空闲连接、用完归还，
   * 文本 BEGIN/COMMIT 会落在不同物理连接上；sqlite 的 db.export() 会关闭并回滚活动事务，
   * 逐批 persist 使 COMMIT 必然失败。两者都必须由驱动内部绑定事务。
   * 其余方言都是单连接，文本事务语句没有此问题，不实现本能力。
   */
  beginTransaction?: () => Promise<DbImportTx>;
}

/** 导入事务句柄（beginTransaction 返回；语句/提交/回滚全部绑定同一物理连接） */
export interface DbImportTx {
  query: (sql: string, params?: unknown[]) => Promise<void>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

/** 活跃连接池：id → 连接（主进程常驻，按配置 id 管理） */
export const connections = new Map<string, ActiveConnection>();
/** 连接建立中（id → in-flight promise）：并发 connectDb 复用同一建立过程，避免重复建连接泄漏 */
export const connecting = new Map<string, Promise<void>>();
/**
 * 数据导入进行中的连接 id 集合：导入事务与用户查询共用同一连接（mysql/pg/sqlite/oracle
 * 单会话；mssql 即使事务走独立物理连接，DELETE 清空也在同一库上）。导入期间 DB_QUERY
 * 直接拒绝，防止用户写入被卷进导入事务（ROLLBACK 连带撤销用户数据 / 用户 COMMIT 截断导入事务）。
 */
export const importingConnections = new Set<string>();

/**
 * 运行中查询注册表（`DB_QUERY` 登记 / `DB_CANCEL_QUERY` 取消）：
 * 实现拆在 queryRegistry.ts（纯逻辑、无 electron 依赖，可单测），此处仅转发，保持调用方路径不变。
 */
export {
  activeRunningQuery,
  createQueryCancel,
  findRunningQuery,
  QueryCancelNotApplicable,
  registerRunningQuery,
  runningQueries,
  unregisterRunningQuery,
  type RunningQuery
} from './queryRegistry';

/**
 * 连接归属：连接 id → 发起该连接的渲染上下文（实现见 ../../connectionOwners.ts）。
 * 约束：ActiveConnection 由 9 个适配器在 createConnection 内构造，加 owner 字段要改一整排签名，
 *       故用并列映射维护归属，与 connections 同生命周期（断开 / 建连失败时同步摘除）。
 */
const ownerRegistry = createConnectionOwnerRegistry();

/** 登记连接归属（建连成功时调用；同一 id 被其它窗口重连时覆盖为新窗口） */
export const bindConnectionOwner = ownerRegistry.bind;

/** 该渲染上下文发起且仍在线的连接 id（供渲染上下文失效时按归属回收） */
export const connectionIdsOwnedBy = ownerRegistry.idsOwnedBy;

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（DB_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
export function loadDriver(kind: DbKind): unknown {
  return loadDriverModule(DB_DRIVERS[kind]);
}

/**
 * 建连期间的断开请求：DB_DISCONNECT 落在 createConnection await 中时 connections
 * 里还没有该 id，disconnect 是空操作，建连完成后连接照常入池（断开被静默吞掉）。
 * 此处登记意图，connect 的 inflight 入池后检查并立即回收。
 */
export const disconnectWhileConnecting = new Set<string>();

export async function disconnect(id: string): Promise<void> {
  const conn = connections.get(id);
  if (conn) {
    disconnectWhileConnecting.delete(id);
    connections.delete(id);
    ownerRegistry.forget(id);
    // 连接池变化推送到渲染层：服务端掉线/主动断开后，侧栏状态点实时熄灭（杜绝假活）
    broadcastConnectedIds();
    try {
      await conn.close();
    } catch {
      // 忽略关闭异常
    }
  } else if (connecting.has(id)) {
    disconnectWhileConnecting.add(id);
  }
}

/** 广播「已建立连接池」变化到渲染层（连接建立/断开/掉线后调用；负载为当前在线连接 id 列表） */
export function broadcastConnectedIds(): void {
  broadcastToAll(IpcChannels.DB_CONNECTED_CHANGED, [...connections.keys()]);
}

export function buildConnectOptions(config: DbConnectionConfig) {
  // databases 允许缺省（validate.ts 的 checkConnectConfig 接受 undefined/null）：
  // 直接取 [0] 会抛 TypeError，缺省/空数组时不指定默认库即可
  const defaultDatabase = Array.isArray(config.databases) ? config.databases[0] : undefined;
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    // 加密存储的密码在此解密
    password: resolvePassword(config.password),
    // 以选定的第一个数据库作为连接默认库（表查询可跨库，不受此限制）
    database: defaultDatabase ?? undefined
  };
}

/** 查询超时（毫秒）：mysql2 客户端侧上限，对齐 pg statement_timeout / mssql requestTimeout，防挂起占用连接 */
export const QUERY_TIMEOUT_MS = 30_000;
