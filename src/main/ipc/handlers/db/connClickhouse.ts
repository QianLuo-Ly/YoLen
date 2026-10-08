import * as https from 'node:https';
import { CLICKHOUSE_SYSTEM_DBS } from '@shared/types';
import type { DbConnectionConfig } from '@shared/types';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../tls';
import { loadDriver, QUERY_TIMEOUT_MS, resolvePassword, type ActiveConnection } from './util';
import { normalizeRows } from './serialize';
import { isResultQuery } from './sqlClassify';

/**
 * ClickHouse 连接（官方 @clickhouse/client，HTTP 接口）。
 *
 * 与其余关系型一致：query 为 SQL 字符串，库/表用 system 系统表列出；
 * 驱动通过 loadDriver 运行时直装（官方包，见 drivers/registry.ts）。
 *
 * 与 mysql/pg/mssql 的差异：
 * - 无持久连接，每次请求独立鉴权（建连时探活验证 url/凭据，错误在建连阶段暴露）；
 * - 不设客户端级默认库：SQL 控制台按标签持 session_id，执行前先 USE 切库（客户端级
 *   database 会以 URL 参数覆盖会话内 USE，故必须留空）；其余查询全限定名，不受影响；
 * - 语句分流：返回结果集的（SELECT/SHOW/DESCRIBE/EXPLAIN/WITH）走 query(format=JSON，
 *   结果自带 meta 列名），其余（DDL/INSERT/ALTER 等）走 command（rowCount = written_rows）；
 * - 参数绑定用服务端 query_params（{p0:String} 占位符），位置参数数组在此映射为命名参数，
 *   值上下文安全替换，标识符位置一律由调用方用 quoteIdent 自行处理；
 * - SSL（config.ssl）：URL 切 https 并用自定义 Agent 放行自签名证书（对齐 PG/MSSQL 的
 *   「自签名也放行」语义；官方客户端内置 HTTPS 连接无 rejectUnauthorized 开关，须 http_agent）；
 * - 客户端级 clickhouse_settings 锁定两项服务端行为：
 *   64 位整数 JSON 引号输出（防 JS 精度丢失，对齐 MySQL bigNumberStrings）；
 *   mutations_sync=1（ALTER UPDATE/DELETE 同步返回，行编辑提交后刷新即可见新数据）。
 */

/** @clickhouse/client createClient 的最小类型（强类型 cast，不依赖驱动类型声明） */
interface ClickHouseClient {
  query: (opts: {
    query: string;
    format?: string;
    query_params?: Record<string, unknown>;
    /** 会话 id：SQL 控制台切库（USE）在该会话内生效 */
    session_id?: string;
    /** 中断信号：abort 即断开该 HTTP 请求（取消长查询用） */
    abort_signal?: AbortSignal;
  }) => Promise<{ json: () => Promise<unknown> }>;
  command: (opts: {
    query: string;
    query_params?: Record<string, unknown>;
    session_id?: string;
    abort_signal?: AbortSignal;
  }) => Promise<{ summary?: Record<string, unknown> }>;
  close: () => Promise<void>;
}

/** format=JSON 的结果结构（meta 提供列名，data 为行数组） */
interface ClickHouseJsonResult {
  meta?: Array<{ name: string; type?: string }>;
  data?: Record<string, unknown>[];
}

/** 位置参数数组 → ClickHouse 命名参数映射（查询内以 {p0:String} 等占位符引用） */
function toQueryParams(params?: unknown[]): Record<string, unknown> | undefined {
  if (!params || params.length === 0) return undefined;
  const map: Record<string, unknown> = {};
  params.forEach((p, i) => {
    map[`p${i}`] = p;
  });
  return map;
}

/** 执行并消费结果流（json() 才触发请求完成/错误抛出，探活与普通查询共用） */
async function drainQuery(client: ClickHouseClient, sql: string): Promise<void> {
  const rs = await client.query({ query: sql, format: 'JSON' });
  await rs.json();
}

export async function createClickhouseConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  const driver = loadDriver('clickhouse') as {
    createClient: (opts: Record<string, unknown>) => ClickHouseClient;
  };
  const password = config.password ? resolvePassword(config.password) : undefined;
  // TLS 校验策略统一解析（未配置 = 放行自签名；配置 CA 后严格校验）
  const tlsOptions = resolveTlsOptions(config, config.ssl);
  const client = driver.createClient({
    // 官方客户端仅支持 HTTP(S) 协议；凭据走 Basic Auth 请求头，不进 URL（防错误日志泄漏）
    url: `${config.ssl ? 'https' : 'http'}://${config.host}:${config.port}`,
    username: config.user || undefined,
    password,
    // SSL 时按统一策略配置证书校验（对齐 PG/MSSQL 语义）：
    // 官方客户端内置 HTTPS 连接无法关闭证书校验，改用自定义 Agent（keepAlive/maxSockets 沿用客户端默认）
    ...(tlsOptions
      ? {
          http_agent: new https.Agent({
            rejectUnauthorized: tlsOptions.rejectUnauthorized,
            ...(tlsOptions.ca ? { ca: tlsOptions.ca } : {}),
            ...(tlsOptions.cert ? { cert: tlsOptions.cert } : {}),
            ...(tlsOptions.key ? { key: tlsOptions.key } : {}),
            keepAlive: true,
            maxSockets: 10
          })
        }
      : {}),
    // 不设客户端级默认库：客户端级 database 会以 URL 参数覆盖会话内 USE 的结果，
    // 导致 SQL 控制台切库失效。控制台按标签持有 session_id，每次执行前先 USE 切库；
    // 其余查询（表数据/DDL）一律全限定名（db.table），不依赖会话默认库。
    // 查询超时保护：单请求 30s 上限，防挂起（对齐 pg statement_timeout / mysql query timeout）
    request_timeout: QUERY_TIMEOUT_MS,
    // 锁定服务端输出/变更语义（对所有请求生效）：
    clickhouse_settings: {
      // UInt64 等 64 位整数以字符串输出，防 JSON.parse 静默丢精度（对齐 MySQL bigNumberStrings）
      output_format_json_quote_64bit_integers: 1,
      // mutation 同步执行：ALTER UPDATE/DELETE 返回时数据已生效（行编辑提交后刷新即可见；
      // 大表 mutation 可能触及 30s 请求超时，失败会明确报错而非静默未生效）
      mutations_sync: 1
    },
    // 请求 User-Agent 标识，便于服务端 query_log 溯源
    application: 'yolen'
  });
  // 建连即探活：HTTP 无独立握手，首次请求完成鉴权/可达性校验，失败在连接阶段暴露
  await drainQuery(client, 'SELECT 1');

  // 当前请求的中断控制器：ClickHouse 走 HTTP，驱动把 abort_signal 透传到该请求，abort 即断开
  let activeAbort: AbortController | null = null;

  return {
    kind: 'clickhouse',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录 SSL 配置：编辑连接后幂等比较发现差异 → 断开重建（HTTPS URL / 证书策略在建连时生效）
    ssl: Boolean(config.ssl),
    tlsFingerprint: tlsOptionsFingerprint(tlsOptions),
    close: () => client.close(),
    ping: async () => {
      await drainQuery(client, 'SELECT 1');
    },
    query: async (sql, params, options) => {
      const queryParams = toQueryParams(params);
      const sessionId = options?.sessionId;
      // 每次查询独占一个中断控制器：abort 时驱动断开该 HTTP 请求，不影响后续查询
      const abort = new AbortController();
      activeAbort = abort;
      try {
        if (isResultQuery(sql)) {
          const rs = await client.query({
            query: sql,
            format: 'JSON',
            query_params: queryParams,
            session_id: sessionId,
            abort_signal: abort.signal
          });
          const parsed = (await rs.json()) as ClickHouseJsonResult;
          const fields = (parsed.meta ?? []).map((m) => m.name);
          return normalizeRows(parsed.data ?? [], fields);
        }
        // 非结果集语句：rowCount = 写入行数（INSERT 的 written_rows；DDL 为 0）
        const res = await client.command({
          query: sql,
          query_params: queryParams,
          session_id: sessionId,
          abort_signal: abort.signal
        });
        const written = Number(res.summary?.['written_rows'] ?? 0);
        return { fields: [], rows: [], rowCount: Number.isFinite(written) ? written : 0 };
      } finally {
        // 按引用比对清理：前一次查询的 finally 不得抹掉后一次登记的控制器
        if (activeAbort === abort) activeAbort = null;
      }
    },
    /** 取消当前查询：断开该 HTTP 请求（无持久连接，不影响后续查询） */
    cancelQuery: async () => {
      const abort = activeAbort;
      if (!abort) throw new Error('当前没有正在执行的查询');
      abort.abort();
    },
    listDatabases: async () => {
      // 过滤系统库（system / INFORMATION_SCHEMA 两种大小写变体），与 mysql/pg/mssql 的系统对象过滤一致
      const sysDbs = CLICKHOUSE_SYSTEM_DBS.map((d) => `'${d}'`).join(', ');
      const rs = await client.query({
        query: `SELECT name FROM system.databases WHERE name NOT IN (${sysDbs}) ORDER BY name`,
        format: 'JSON'
      });
      const parsed = (await rs.json()) as ClickHouseJsonResult;
      return (parsed.data ?? []).map((r) => String(r['name'] ?? '')).filter(Boolean);
    },
    listTables: async (database) => {
      // 含视图（engine=View/MaterializedView，可查询）；字典对象（engine=Dictionary）非用户表，隐藏
      const rs = await client.query({
        query:
          "SELECT name FROM system.tables WHERE database = {p0:String} AND engine NOT IN ('Dictionary') ORDER BY name",
        format: 'JSON',
        query_params: { p0: database }
      });
      const parsed = (await rs.json()) as ClickHouseJsonResult;
      return (parsed.data ?? []).map((r) => String(r['name'] ?? '')).filter(Boolean);
    }
  };
}
