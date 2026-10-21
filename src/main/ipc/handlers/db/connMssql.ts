import { quoteIdent } from '@shared/utils';
import type { DbConnectionConfig } from '@shared/types';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../tls';
import { loadDriver, resolvePassword, type ActiveConnection } from './util';
import { normalizeRows } from './serialize';

/** mssql 结果集：行数组 + 列元数据（node-mssql 对每个结果集（含 0 行）都挂 columns，供空集取列名） */
interface MssqlRecordset extends Array<Record<string, unknown>> {
  columns?: Record<string, unknown>;
}

/** mssql Request 的最小链式类型（input 返回自身，支持连续绑定参数） */
interface MssqlRequest {
  input(name: string, value: unknown): MssqlRequest;
  query(sqlStr: string): Promise<{
    recordset?: MssqlRecordset | null;
    rowsAffected?: number[];
  }>;
  /** 中断该请求（mssql 原生能力，连接池保持可用） */
  cancel(): void;
}

/**
 * 创建 SQL Server 连接（mssql 驱动）：query 为 SQL 字符串，库与表用系统表列出。
 * 模式与 mysql/pg 一致（loadDriver + 强类型 cast 到具体 driver 形态）。
 */
export async function createMssqlConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('mssql') as {
    connect: (cfg: Record<string, unknown>) => Promise<{
      request: () => MssqlRequest;
      on: (ev: string, fn: (e: Error) => void) => void;
      close: () => Promise<void>;
    }>;
    // 事务：导入需要 BEGIN/COMMIT 落在同一物理连接（pool.request() 每次取空闲连接，
    // 文本事务语句会各落各的连接，事务语义失效）
    Transaction: new (conn: unknown) => {
      begin: () => Promise<void>;
      commit: () => Promise<void>;
      rollback: () => Promise<void>;
    };
    Request: new (conn: unknown) => MssqlRequest;
  };
  const password = config.password ? resolvePassword(config.password) : undefined;
  // TLS 校验策略统一解析（未配置 = 不校验证书链，与历史行为一致；配置 CA 后转为严格校验）
  const tlsOptions = resolveTlsOptions(config, config.ssl);
  const hasClientCert = Boolean(tlsOptions?.ca || tlsOptions?.cert || tlsOptions?.key);
  const pool = await driver.connect({
    server: config.host,
    port: config.port,
    user: config.user || undefined,
    password,
    database: 'master',
    // encrypt 随配置切换：云端强制加密（Azure SQL）须 encrypt:true，否则连接被拒
    options: {
      encrypt: Boolean(config.ssl),
      // trustServerCertificate=true 即「不校验证书链」；由统一 TLS 策略决定，
      // 未配置时保持历史行为（放行自签名），配置 CA 或选择严格校验后转为校验
      trustServerCertificate: tlsOptions ? !tlsOptions.rejectUnauthorized : true,
      // 自定义 CA / 客户端证书经 tedious 的 cryptoCredentialsDetails 下发
      ...(hasClientCert
        ? {
            cryptoCredentialsDetails: {
              ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
              ...(tlsOptions?.cert ? { cert: tlsOptions.cert } : {}),
              ...(tlsOptions?.key ? { key: tlsOptions.key } : {})
            }
          }
        : {})
    },
    connectionTimeout: 10_000,
    requestTimeout: 30_000
  });
  // 监听连接池异步错误，防主进程崩溃
  pool.on('error', (err: Error) => {
    console.error(`[mssql] 连接池错误（${config.name ?? config.host}）:`, err?.message ?? err);
  });
  // 当前执行中的请求：供 cancelQuery 中断（同一连接串行执行，单槽位足够）
  let activeRequest: MssqlRequest | null = null;
  return {
    kind: 'mssql',
    host: config.host,
    port: config.port,
    user: config.user,
    // 记录加密配置：编辑连接后幂等比较发现差异 → 断开重建使新配置生效
    ssl: Boolean(config.ssl),
    tlsFingerprint: tlsOptionsFingerprint(tlsOptions),
    close: () => pool.close(),
    ping: async () => {
      await pool.request().query('SELECT 1');
    },
    query: async (sqlStr, params) => {
      let req = pool.request();
      if (params) {
        params.forEach((p, i) => {
          req = req.input(`p${i}`, p);
        });
      }
      // 登记当前请求：cancelQuery 通过它下发中断（同一连接串行执行，单槽位足够）
      activeRequest = req;
      try {
        const result = await req.query(sqlStr);
        // mssql：SELECT 返回 recordset（行集，0 行时为空数组），其他返回 rowsAffected。
        // 0 行 SELECT 也走归一化：行内无键时从驱动提供的 columns 元数据取列名，保住列头
        // （与 mysql/pg 一致：即使无数据也能看到列结构，而非 fields:[]）
        if (Array.isArray(result.recordset)) {
          const rows = result.recordset;
          const keys = new Set<string>();
          rows.forEach((r) => Object.keys(r).forEach((k) => keys.add(k)));
          if (result.recordset.columns) {
            Object.keys(result.recordset.columns).forEach((k) => keys.add(k));
          }
          return normalizeRows(rows, [...keys]);
        }
        return {
          fields: [],
          rows: [],
          // 批处理（控制台前置 USE [db]; 的同一请求）rowsAffected 为逐语句数组，
          // 取末条才是用户语句的影响行数（USE 自身计 0）
          rowCount: (() => {
            const ra = result.rowsAffected;
            return ra && ra.length > 0 ? (ra[ra.length - 1] ?? 0) : 0;
          })()
        };
      } finally {
        // 按引用比对清理：前一次查询的 finally 不得抹掉后一次登记的请求
        if (activeRequest === req) activeRequest = null;
      }
    },
    /** 取消当前查询：mssql 原生支持请求级取消，只中断该请求、连接池保持可用 */
    cancelQuery: async () => {
      const req = activeRequest;
      if (!req) throw new Error('当前没有正在执行的查询');
      req.cancel();
    },
    /** 导入事务：pool.transaction() 绑定同一物理连接（见 util.ts beginTransaction 注释） */
    beginTransaction: async () => {
      const tx = new driver.Transaction(pool);
      await tx.begin();
      return {
        query: async (sqlStr, params) => {
          let req = new driver.Request(tx);
          if (params) {
            params.forEach((p, i) => {
              req = req.input(`p${i}`, p);
            });
          }
          await req.query(sqlStr);
        },
        commit: () => tx.commit(),
        rollback: () => tx.rollback()
      };
    },
    listDatabases: async () => {
      const r = await pool
        .request()
        .query(
          "SELECT name FROM sys.databases WHERE name NOT IN ('master','tempdb','model','msdb') ORDER BY name"
        );
      return ((r.recordset ?? []) as { name: string }[]).map((x) => x.name);
    },
    listTables: async (database) => {
      // 不执行 USE 切换（连接池会串库）；返回 "schema|table" 格式（与 PG 一致），
      // 前端 parseTableEntries 按 | 解析出真实 schema（默认 dbo），避免回退 public 导致表打不开
      const dbRef = quoteIdent('mssql', database);
      // 表 + 视图（视图用 DROP VIEW 删除，树中与表同级展示）
      const r = await pool.request().query(
        `SELECT s.name AS SCHEMA_NAME, t.name AS TABLE_NAME
           FROM ${dbRef}.sys.tables t
           JOIN ${dbRef}.sys.schemas s ON s.schema_id = t.schema_id
           WHERE t.is_ms_shipped = 0
         UNION ALL
         SELECT s.name AS SCHEMA_NAME, v.name AS TABLE_NAME
           FROM ${dbRef}.sys.views v
           JOIN ${dbRef}.sys.schemas s ON s.schema_id = v.schema_id
           WHERE v.is_ms_shipped = 0
         ORDER BY SCHEMA_NAME, TABLE_NAME`
      );
      return ((r.recordset ?? []) as { SCHEMA_NAME: string; TABLE_NAME: string }[]).map(
        (x) => `${x.SCHEMA_NAME}|${x.TABLE_NAME}`
      );
    }
  };
}
