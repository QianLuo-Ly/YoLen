import { isMysqlFamily, type DbConnectionConfig } from '@shared/types';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../security/tls';
import {
  buildConnectOptions,
  connections,
  disconnect,
  loadDriver,
  QUERY_TIMEOUT_MS,
  type ActiveConnection
} from './util';
import { normalizeRows } from './serialize';

/**
 * MySQL 协议族连接（mysql / mariadb / doris 共用 mysql2 驱动）：
 * MariaDB 协议与 MySQL 兼容、Doris 走 MySQL 协议（FE query 端口 9030）。
 * 与其余类型一致按「一类型族一文件」组织，conn.ts 仅做分发。
 */
export async function createMysqlConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  // 防御：本函数只服务 MySQL 协议族（dispatch 已按 isMysqlFamily 分发，此处兜底防误调）
  if (!isMysqlFamily(config.kind)) {
    throw new Error(`不支持的数据库类型：${config.kind}`);
  }
  const driver = loadDriver('mysql') as {
    createConnection: (opts: Record<string, unknown>) => Promise<{
      end: () => Promise<void>;
      query: (
        sql: string | { sql: string; timeout: number },
        values?: unknown[]
      ) => Promise<unknown>;
      on: (ev: string, fn: (err: Error) => void) => void;
      /** mysql2 连接状态（'closed' 表示连接已失效，服务端断开/网络错误后） */
      state?: string;
      /** 服务端连接线程 ID（取消查询时作为 KILL QUERY 的入参） */
      threadId?: number;
    }>;
  };
  // TLS 校验策略与证书链统一解析（未配置 = 放行自签名，兼容云端强制 SSL 的实例；配置 CA 后严格校验）
  const tlsOptions = resolveTlsOptions(config, config.ssl);
  // 连接参数留一份：取消查询要另开一条临时连接下发 KILL QUERY，需复用同一套凭据与 TLS 配置
  const connectOptions = {
    ...buildConnectOptions(config),
    connectTimeout: 10_000,
    // 连接字符集 utf8mb4：完整支持中文/emoji 等 4 字节字符（mysql2 默认 utf8mb3，插入 emoji 会报错或乱码）
    charset: 'UTF8MB4_UNICODE_CI',
    // 日期列以原生字符串返回（不转 JS Date），避免 ISO 格式被 MySQL 拒绝
    dateStrings: true,
    // BIGINT 大数（雪花 ID 等）以字符串返回，避免 JS 浮点静默丢精度（开启 supportBigNumbers 时必须同时开启）
    supportBigNumbers: true,
    bigNumberStrings: true,
    // SSL：配置开启后启用（自签名证书放行，兼容云端强制 SSL 的 MySQL/MariaDB/Doris 实例）
    ...(tlsOptions ? { ssl: tlsOptions } : {})
  };
  const conn = await driver.createConnection(connectOptions);
  // 先建连接对象再挂错误监听：监听内需要 active 自身引用做身份守卫（见下）
  const active: ActiveConnection = {
    kind: config.kind,
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    ssl: Boolean(config.ssl),
    tlsFingerprint: tlsOptionsFingerprint(tlsOptions),
    close: () => conn.end(),
    ping: async () => {
      // 与 query 相同的客户端超时机制，避免服务端无响应时永久挂起
      await conn.query({ sql: 'SELECT 1', timeout: QUERY_TIMEOUT_MS });
    },
    query: async (sql, params) => {
      try {
        // 查询超时保护：客户端侧 30s 上限（对齐 pg statement_timeout / mssql requestTimeout）
        const [rows, fields] = (await conn.query({ sql, timeout: QUERY_TIMEOUT_MS }, params)) as [
          unknown,
          { map: (fn: (f: { name: string }) => string) => string[] } | undefined
        ];
        const fieldNames = fields?.map((f) => f.name) ?? [];
        if (Array.isArray(rows)) {
          return normalizeRows(rows, fieldNames);
        }
        const header = rows as { affectedRows?: number };
        return { fields: [], rows: [], rowCount: header.affectedRows ?? 0 };
      } catch (error) {
        // 连接已失效（服务端断开/网络错误）：从池中移除，避免残留 closed 连接反复报错；
        // 下次操作（刷新/重连）走 connectDb 的 ping 活性探测 → 自动重建。
        // 身份守卫：只有池中该 id 确为本实例时才摘除（DB_TEST 临时连接共用 config.id，不得误杀）
        if (conn.state === 'closed' && connections.get(config.id)?.close === active.close) {
          void disconnect(config.id);
        }
        throw error;
      }
    },
    /**
     * 取消当前查询：MySQL 协议族（含 MariaDB / Doris）不支持客户端侧中断，
     * 另开一条临时连接执行 `KILL QUERY <threadId>`。
     *
     * 用 KILL QUERY（只杀当前语句）而非 KILL CONNECTION：后者会把连接一起废掉，
     * 用户取消后还得重连才能继续查——取消查询不该以牺牲连接为代价。
     */
    cancelQuery: async () => {
      const threadId = Math.trunc(Number(conn.threadId));
      if (!Number.isFinite(threadId) || threadId <= 0) {
        throw new Error('未能获取连接线程 ID，无法中断（请稍后重试）');
      }
      const killer = await driver.createConnection(connectOptions);
      try {
        // threadId 已收敛为整数，拼接无注入面
        await killer.query(`KILL QUERY ${threadId}`);
      } finally {
        await killer.end().catch(() => undefined);
      }
    }
  };
  // 服务端断连等异步错误必须监听，否则 mysql2 抛 uncaughtException 崩溃主进程（与 pg/redis 一致）；
  // 连接已失效：从池中移除（残留 closed 连接会让后续查询反复失败；下次操作走 connectDb 幂等重建）。
  // 身份守卫：DB_TEST 临时连接与本连接共用 config.id，只有池中该 id 确为本实例时才摘除，
  // 否则测试连接的异步错误会误杀同 id 的正式连接（close 闭包每实例唯一，可作身份指纹）
  conn.on('error', (err: Error) => {
    console.error(`[mysql] 连接错误（${config.name ?? config.host}）:`, err?.message ?? err);
    if (connections.get(config.id)?.close === active.close) void disconnect(config.id);
  });
  return active;
}
