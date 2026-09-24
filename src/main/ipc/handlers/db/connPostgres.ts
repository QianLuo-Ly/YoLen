import type { DbConnectionConfig } from '@shared/types';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../tls';
import { buildConnectOptions, connections, disconnect, loadDriver, type ActiveConnection } from './util';
import { normalizeRows } from './serialize';

/**
 * PostgreSQL 连接（官方 pg 驱动，Client 单连接）。
 * 与其余类型一致按「一类型一文件」组织，conn.ts 仅做分发。
 * 注意：PG 连接固定单库（databases[0]），listTables/schema 查询据此校验请求库避免跨库误导。
 */
export async function createPostgresConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  if (config.kind !== 'postgres') {
    throw new Error(`不支持的数据库类型：${config.kind}`);
  }
  const driver = loadDriver('postgres') as {
    Client: new (opts: Record<string, unknown>) => {
      connect: () => Promise<void>;
      end: () => Promise<void>;
      query: (
        sql: string,
        values?: unknown[]
      ) => Promise<{
        fields: { name: string }[];
        rows: unknown[];
        rowCount: number | null;
      }>;
    };
  };
  // TLS 校验策略统一解析（未配置 = 放行自签名；配置 CA 后严格校验，避免 CA 形同虚设）
  const tlsOptions = resolveTlsOptions(config, config.ssl);
  const client = new driver.Client({
    ...buildConnectOptions(config),
    connectionTimeoutMillis: 10_000,
    // SSL：配置开启后启用（服务端要求 SSL 时否则连不上）
    ...(tlsOptions ? { ssl: tlsOptions } : {})
  });
  // 查询串行队列：pg Client 单连接并发 query 会触发弃用警告（pg@9 起抛错），
  // 前一个查询失败不阻断队列（错误由调用方捕获），保证后续任务照常执行
  let queryChain: Promise<unknown> = Promise.resolve();
  const runSerial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queryChain.then(task);
    queryChain = next.catch(() => undefined);
    return next;
  };
  // 先建连接对象再挂错误监听：监听内需要 active 自身引用做身份守卫（见下）
  const active: ActiveConnection = {
    kind: 'postgres',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录实际绑定库：PG 连接固定单库，供 listTables 校验请求库避免跨库误导
    database: config.databases[0],
    // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    ssl: Boolean(config.ssl),
    tlsFingerprint: tlsOptionsFingerprint(tlsOptions),
    close: () => client.end(),
    // pg Client 单连接不支持并发 query（pg@8 弃用警告、pg@9 起抛错）：串行化保证同一连接上一次一个查询
    ping: async () => {
      await runSerial(() => client.query('SELECT 1'));
    },
    query: async (sql, params) => {
      const res = await runSerial(() => client.query(sql, params));
      return normalizeRows(
        res.rows,
        res.fields.map((f) => f.name)
      );
    }
  };
  // PG 服务器断连/会话被终止时若无 error 监听会抛 uncaughtException 崩溃主进程；
  // 连接已失效：从池中移除（与 MySQL 对齐；残留死连接会让后续查询反复失败，
  // 下次操作走 connectDb 的 ping 活性探测 → 自动重建）。
  // 身份守卫：DB_TEST 临时连接与本连接共用 config.id，只有池中该 id 确为本实例时才摘除，
  // 否则测试连接的异步错误会误杀同 id 的正式连接（close 闭包每实例唯一，可作身份指纹）
  (client as unknown as { on: (ev: string, fn: (e: Error) => void) => void }).on(
    'error',
    (err: Error) => {
      console.error(`[pg] 连接错误（${config.name ?? config.host}）:`, err?.message ?? err);
      if (connections.get(config.id)?.close === active.close) void disconnect(config.id);
    }
  );
  await client.connect();
  // 查询超时保护：单条查询 30s 上限，防挂起阻塞该连接后续所有操作
  try {
    await client.query("SET statement_timeout = '30s'");
  } catch {
    // 设置失败不阻断（部分环境不允许 SET）
  }
  return active;
}
