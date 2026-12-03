import type { DbConnectionConfig } from '@shared/types';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../security/tls';
import {
  buildConnectOptions,
  connections,
  disconnect,
  loadDriver,
  type ActiveConnection
} from './util';
import { QueryCancelNotApplicable } from './queryRegistry';
import { normalizeRows } from './serialize';

/**
 * PostgreSQL 连接（官方 pg 驱动，Client 单连接）。
 * 与其余类型一致按「一类型一文件」组织，conn.ts 仅做分发。
 *
 * **跨库模型**：PG 会话不能切库（没有 `USE`，也不能跨库查询），一条连接只属于一个库。
 * 因此「多选库」由连接层兜住：`query(sql, params, { database })` 指定目标库时，
 * 若与主连接所在库不同，就为该库**按需另开一条辅助连接**并复用（Map 缓存，断开时统一关闭）。
 * 这样选库弹窗、侧栏树、表数据视图、SQL 控制台都不必关心「连接绑的是哪个库」。
 *
 * 辅助连接只跑用户显式要求的库，不会主动连克隆；上限 MAX_AUX_CLIENTS 条，
 * 超出后按「最久未使用且空闲」淘汰，防止展开一堆库把服务端 max_connections 抽干。
 */

/** 辅助连接上限（同一配置下同时打开的其它库数量） */
const MAX_AUX_CLIENTS = 12;

interface PgResult {
  fields: { name: string }[];
  rows: unknown[];
  rowCount: number | null;
}

interface PgClientLike {
  connect: () => Promise<void>;
  end: () => Promise<void>;
  /** 后端会话进程号（取消查询时作为 pg_cancel_backend 的入参） */
  processID?: number;
  query: (sql: string, values?: unknown[]) => Promise<PgResult>;
}

/** 一条 pg 连接 + 它自己的串行队列（Client 并发 query 在 pg@9 起会抛错） */
interface PgHandle {
  client: PgClientLike;
  runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  /** 正在执行/排队的查询数（淘汰时只挑空闲连接） */
  pending: number;
  lastUsed: number;
}

/** 串行队列：前一个失败不阻断后续（错误由调用方捕获） */
function createSerialChain(): <T>(task: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    return next;
  };
}

export async function createPostgresConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  if (config.kind !== 'postgres') {
    throw new Error(`不支持的数据库类型：${config.kind}`);
  }
  const driver = loadDriver('postgres') as {
    Client: new (opts: Record<string, unknown>) => PgClientLike;
  };
  // TLS 校验策略统一解析（未配置 = 放行自签名；配置 CA 后严格校验，避免 CA 形同虚设）
  const tlsOptions = resolveTlsOptions(config, config.ssl);
  // 连接参数留一份：辅助连接 / 取消查询都复用同一套凭据、TLS 与隧道地址
  const clientOptions = {
    ...buildConnectOptions(config),
    connectionTimeoutMillis: 10_000,
    // SSL：配置开启后启用（服务端要求 SSL 时否则连不上）
    ...(tlsOptions ? { ssl: tlsOptions } : {})
  };
  const client = new driver.Client(clientOptions);
  const mainHandle: PgHandle = {
    client,
    runSerial: createSerialChain(),
    pending: 0,
    lastUsed: Date.now()
  };
  /** 用户配置的默认库（数据来源：databases[0]；允许缺省，此时依赖服务端默认 search_path） */
  const configuredDatabase = Array.isArray(config.databases) ? config.databases[0] : undefined;
  /** 主连接实际所在库（惰性解析一次）：配置可能缺省或与实际不符，以服务端为准 */
  let actualDatabase: string | null | undefined;
  /** 目标库 → 辅助连接（含主连接实际库之外的其它库） */
  const auxClients = new Map<string, PgHandle>();
  /** 辅助连接建立中：并发请求同一库时复用同一握手，避免重复建连泄漏 */
  const auxPending = new Map<string, Promise<PgHandle>>();
  let closing = false;

  const attachErrorListener = (target: PgClientLike, onError: (err: Error) => void): void => {
    // 服务器断连/会话被终止时若无 error 监听会抛 uncaughtException 崩溃主进程
    (target as unknown as { on: (ev: string, fn: (e: Error) => void) => void }).on(
      'error',
      onError
    );
  };

  /**
   * 主连接实际所在库（建连时已解析；解析失败则退回配置值）。
   * 路由判断只查内存，不排主连接的查询队列。
   */
  const currentDatabase = (): string | null => actualDatabase ?? configuredDatabase?.trim() ?? null;

  /** 淘汰「最久未使用且空闲」的辅助连接，保证同时打开的库数量有上限 */
  const evictIdleAuxClients = (): void => {
    while (auxClients.size > MAX_AUX_CLIENTS) {
      const now = Date.now();
      let victimKey: string | null = null;
      let victim: PgHandle | null = null;
      for (const [db, handle] of auxClients) {
        if (handle.pending > 0) continue;
        // 刚被取用的句柄可能正处在「handleFor 已返回、尚未计入 pending」的微任务窗口内，
        // 淘汰它会让即将执行的语句撞上已关闭的连接：保守跳过（宁可暂时超限）
        if (now - handle.lastUsed < 1_000) continue;
        if (!victim || handle.lastUsed < victim.lastUsed) {
          victimKey = db;
          victim = handle;
        }
      }
      // 全部都在跑查询或刚被取用：本次不淘汰（宁可短暂超限，也不打断正在执行的语句）
      if (!victim || victimKey === null) return;
      auxClients.delete(victimKey);
      void victim.client.end().catch(() => undefined);
    }
  };

  const openAuxClient = async (database: string): Promise<PgHandle> => {
    const aux = new driver.Client({ ...clientOptions, database });
    const handle: PgHandle = {
      client: aux,
      runSerial: createSerialChain(),
      pending: 0,
      lastUsed: Date.now()
    };
    // 辅助连接掉线只影响该库：摘掉缓存即可（下次访问重新建连），不能连坐主连接
    attachErrorListener(aux, (err) => {
      console.error(`[pg] 辅助连接（${database}）错误:`, err?.message ?? err);
      if (auxClients.get(database) === handle) auxClients.delete(database);
    });
    try {
      await aux.connect();
      if (closing) {
        await aux.end().catch(() => undefined);
        throw new Error('连接已关闭');
      }
      // 只缓存「已连上」的句柄：提前入表会让并发请求拿到尚未 connect 的 client
      auxClients.set(database, handle);
      // 握手耗时可能较长：刷新最近使用时刻，避免刚建好的连接被立刻当作最旧一条淘汰
      handle.lastUsed = Date.now();
      // 查询超时保护：与主连接一致
      try {
        await aux.query("SET statement_timeout = '30s'");
      } catch {
        // 设置失败不阻断（部分环境不允许 SET）
      }
      evictIdleAuxClients();
      return handle;
    } catch (error) {
      if (auxClients.get(database) === handle) auxClients.delete(database);
      await aux.end().catch(() => undefined);
      throw error;
    }
  };

  /** 取目标库的执行句柄：省略/等于主连接库 → 主连接；否则按需建辅助连接 */
  const handleFor = async (database?: string): Promise<PgHandle> => {
    const target = (database ?? '').trim();
    if (!target) return mainHandle;
    if (currentDatabase() === target) return mainHandle;
    const pending = auxPending.get(target);
    if (pending) return pending;
    const cached = auxClients.get(target);
    if (cached) return cached;
    const promise = openAuxClient(target).finally(() => auxPending.delete(target));
    auxPending.set(target, promise);
    return promise;
  };

  /** 另开临时连接下发 pg_cancel_backend（pg 没有客户端侧取消 API） */
  const cancelBackend = async (pid: number | undefined): Promise<void> => {
    if (!Number.isFinite(pid)) {
      throw new Error('未能获取后端会话 ID，无法中断（请稍后重试）');
    }
    const canceller = new driver.Client(clientOptions);
    try {
      await canceller.connect();
      await canceller.query('SELECT pg_cancel_backend($1)', [pid]);
    } finally {
      await canceller.end().catch(() => undefined);
    }
  };

  // 先建连接对象再挂错误监听：监听内需要 active 自身引用做身份守卫（见下）
  const active: ActiveConnection = {
    kind: 'postgres',
    host: config.host,
    port: config.port,
    user: config.user,
    // 主连接所在库（其余库由辅助连接承载，见文件头注释）
    database: configuredDatabase,
    // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    ssl: Boolean(config.ssl),
    tlsFingerprint: tlsOptionsFingerprint(tlsOptions),
    close: async () => {
      closing = true;
      const aux = [...auxClients.values()];
      auxClients.clear();
      auxPending.clear();
      await Promise.allSettled(aux.map((h) => h.client.end()));
      await client.end();
    },
    // pg Client 单连接不支持并发 query（pg@8 弃用警告、pg@9 起抛错）：串行化保证同一连接上一次一个查询
    ping: async () => {
      await mainHandle.runSerial(() => client.query('SELECT 1'));
    },
    /**
     * 执行语句：`options.database` 指定目标库时路由到该库的连接（主连接或辅助连接），
     * 各连接内部串行。
     *
     * 取消：按**本次查询实际使用的连接**的后端 pid 下发 pg_cancel_backend，
     * 经 cancelHooks 注册为「本次查询专属」回调（多库并存时连接级 pid 可能是别人的语句）。
     * 尚未开始执行（仍在队列里）时抛 QueryCancelNotApplicable —— 此时 kill 会误伤
     * 同连接上正在跑的语句，宁可按「无法中断」如实告知。
     */
    query: async (sql, params, options, cancelHooks) => {
      let started = false;
      // 实际执行该语句的连接：先登记取消回调，再等辅助连接就绪（取消请求可能早于建连完成）
      let target: PgHandle | null = null;
      cancelHooks?.registerCancel(async () => {
        if (!started) {
          throw new QueryCancelNotApplicable(
            '该查询尚未开始执行（排队中），无法中断；请等待其开始后再取消'
          );
        }
        await cancelBackend(target?.client.processID);
      });
      const handle = await handleFor(options?.database);
      target = handle;
      handle.lastUsed = Date.now();
      handle.pending += 1;
      try {
        const res = await handle.runSerial(() => {
          started = true;
          return handle.client.query(sql, params);
        });
        return normalizeRows(
          res.rows,
          res.fields.map((f) => f.name)
        );
      } finally {
        handle.pending -= 1;
      }
    },
    cancelQuery: async () => cancelBackend(client.processID),
    /**
     * 释放某库的辅助连接（删库前由 DB_RELEASE_DATABASE 调用）。
     * 不释放的话，浏览过该库就会一直挂着一条会话，DROP DATABASE 必然报
     * 「database is being accessed by other users」——这是多选库带来的新前置条件，
     * 不能指望用户手动断开整条连接。
     */
    releaseDatabase: async (database) => {
      const db = database.trim();
      if (!db) return;
      const handle = auxClients.get(db);
      if (!handle) return;
      auxClients.delete(db);
      await handle.client.end().catch(() => undefined);
    }
  };
  // PG 服务器断连/会话被终止时若无 error 监听会抛 uncaughtException 崩溃主进程；
  // 连接已失效：从池中移除（与 MySQL 对齐；残留死连接会让后续查询反复失败，
  // 下次操作走 connectDb 的 ping 活性探测 → 自动重建）。
  // 身份守卫：DB_TEST 临时连接与本连接共用 config.id，只有池中该 id 确为本实例时才摘除，
  // 否则测试连接的异步错误会误杀同 id 的正式连接（close 闭包每实例唯一，可作身份指纹）
  attachErrorListener(client, (err: Error) => {
    console.error(`[pg] 连接错误（${config.name ?? config.host}）:`, err?.message ?? err);
    if (connections.get(config.id)?.close === active.close) void disconnect(config.id);
  });
  await client.connect();
  // 建连后一次性解析实际所在库：配置可能缺省或带空白，且「按库路由」不能排在
  // 主连接正在执行的查询后面（惰性解析会在长查询期间把首次跨库访问卡住）
  try {
    const res = await client.query('SELECT current_database() AS db');
    const row = res.rows[0] as Record<string, unknown> | undefined;
    actualDatabase = String(row?.['db'] ?? '') || null;
  } catch {
    actualDatabase = null;
  }
  // 查询超时保护：单条查询 30s 上限，防挂起阻塞该连接后续所有操作
  try {
    await client.query("SET statement_timeout = '30s'");
  } catch {
    // 设置失败不阻断（部分环境不允许 SET）
  }
  return active;
}
