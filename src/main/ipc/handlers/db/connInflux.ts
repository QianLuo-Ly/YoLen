import * as https from 'node:https';
import { fluxListMeasurements } from '@shared/utils';
import type { DbConnectionConfig } from '@shared/types';
import { resolveTlsOptions, tlsOptionsFingerprint } from '../../security/tls';
import { loadDriver, QUERY_TIMEOUT_MS, resolvePassword, type ActiveConnection } from './util';
import { normalizeRows, QUERY_ROW_LIMIT } from './serialize';
import { toFluxRow, unionFields, type FluxTableMetaLike } from './fluxResult';

/**
 * InfluxDB 连接（官方 @influxdata/influxdb-client，HTTP 接口 8086，仅 InfluxDB 2.x）。
 *
 * 配置映射：查询 API 必须携带 org，「用户名」字段承载 org、「密码」字段承载 API Token
 * （InfluxDB 2.x 默认开启认证，Token 通常必填；空 Token 仅适用于自行关闭鉴权的代理/测试实例）。
 * 树形结构 Bucket=库、Measurement=表；查询语言为 Flux，
 * 经 SQL 控制台整段执行（Flux 无多语句与分号语义，控制台不做语句切分）。
 *
 * 与 ClickHouse（同为 HTTP 型连接）的差异：
 * - 取消：queryRows 的 useCancellable 停止消费响应流并立即完成 Promise（驱动不销毁 TCP，
 *   服务端查询会自然跑完，但客户端已按「已取消」返回，不阻塞界面）；
 * - 取值：行对象保留 annotated CSV 原始字符串（见 fluxResult.ts 的精度取舍说明）；
 * - 行数上限：collect 全量流的驱动 API 一律不用，统一走 queryRows + 行数上限触发的
 *   cancellable 取消（超过上限即停止消费，hasMore 标记截断）；
 * - TLS：官方客户端经 transportOptions.agent 接受 node https.Agent，证书策略与 PG/MSSQL 对齐。
 */

/** 驱动最小类型（强类型 cast，不依赖驱动类型声明） */
interface InfluxCancellable {
  cancel: () => void;
  isCancelled: () => boolean;
}

interface InfluxQueryApi {
  queryRows: (
    query: string,
    consumer: {
      next: (values: string[], tableMeta: FluxTableMetaLike) => void | boolean;
      error: (error: Error) => void;
      complete: () => void;
      useCancellable?: (cancellable: InfluxCancellable) => void;
    }
  ) => void;
}

interface InfluxClient {
  getQueryApi: (org: string) => InfluxQueryApi;
}

/** 一次 Flux 查询的执行状态：用户取消标记 + 驱动 cancellable（查询期取消经此下发） */
interface FluxQueryState {
  userCancelled: boolean;
  cancellable: InfluxCancellable | null;
}

/** Measurement 列表上限（超过回传 truncated 标记，与 Redis 键列表同一约定） */
const MEASUREMENTS_MAX = 500;
/** Bucket 列表上限（Bucket 为租户级有界资源，正常远小于此；防御性兜底） */
const BUCKETS_MAX = 10_000;

/**
 * 探活脚本：array.from 是纯内存常量表，不读任何 Bucket。
 * 校验「地址可达 + Token 有效 + org 存在 + Flux 引擎可用」四件事。
 *
 * 不能用 `buckets()` 探活：InfluxDB 推荐的 Custom Token 只授予单个 Bucket 的读写权限，
 * 缺少 list-buckets 权限时 buckets() 直接 401/403 —— 会让「能查数据」的 Token 连建连都失败。
 * Bucket 列举权限不足应由 listDatabases 的 403 提示暴露，而不是一票否决整个连接。
 */
const PROBE_FLUX = 'import "array"\narray.from(rows: [{_value: 1}])';

/**
 * 主机字段规范化：InfluxDB 是唯一用 host/port 拼 URL 的连接类型，错误格式会拼出
 * 非法 URL 并退化成莫名其妙的 DNS 错误（`http://http://host:8086` → ENOTFOUND http）。
 * 这里显式拒绝带协议/路径/端口的输入（比静默剥离更容易让用户发现填错了位置），
 * IPv6 裸地址自动补方括号（URL 要求 `http://[::1]:8086`）。
 */
function normalizeHostField(raw: string): string {
  const host = raw.trim();
  if (!host) throw new Error('主机不能为空');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host) || /[/?#]/.test(host)) {
    throw new Error('「主机」只填主机名或 IP，不要带 http:// 前缀或路径（协议由「SSL」开关切换）');
  }
  if (host.startsWith('[')) return host;
  const colons = host.split(':').length - 1;
  if (colons === 0) return host;
  // 两个以上冒号且字符合法 → 视为 IPv6（如 ::1 / fe80::1）
  if (colons >= 2 && /^[0-9a-fA-F:.]+$/.test(host)) return `[${host}]`;
  throw new Error('「主机」不要包含端口，端口请填在「端口」栏');
}

/**
 * 执行 Flux 查询并收集行（上限 maxRows，超限停止消费并置 hasMore）。
 *
 * 取消语义：用户取消（state.userCancelled）时 reject「查询已取消」——调用方 ops.ts 据此
 * 返回 cancelled 结果（与 ClickHouse 的 abort 抛错同路径）；行数上限触发的停止则正常
 * resolve（是截断，不是取消）。
 */
function runFluxQuery(
  api: InfluxQueryApi,
  flux: string,
  maxRows: number,
  state: FluxQueryState
): Promise<{ rows: Record<string, unknown>[]; hasMore: boolean }> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    let hasMore = false;
    let finished = false;
    api.queryRows(flux, {
      next: (values, tableMeta) => {
        if (finished) return true;
        if (rows.length >= maxRows) {
          // 行数上限：标记截断并停止消费。注意不可在此置 finished——驱动收到 cancel()
          // 会同步回调 complete()，此处若挡掉，complete 分支就不会再 resolve（曾致查询挂死）。
          hasMore = true;
          state.cancellable?.cancel();
          return true;
        }
        rows.push(toFluxRow(values, tableMeta));
        return true;
      },
      error: (error) => {
        if (finished) return;
        finished = true;
        reject(error);
      },
      complete: () => {
        if (finished) return;
        finished = true;
        // 用户中断：reject 走 cancelled 路径（不把半截数据伪装成成功结果）
        if (state.userCancelled) {
          reject(new Error('查询已取消'));
          return;
        }
        resolve({ rows, hasMore });
      },
      useCancellable: (cancellable) => {
        state.cancellable = cancellable;
      }
    });
  });
}

export async function createInfluxConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  const driver = loadDriver('influxdb') as {
    InfluxDB: new (opts: Record<string, unknown>) => InfluxClient;
  };
  const org = config.user.trim();
  if (!org) {
    throw new Error('InfluxDB 2.x 查询需要 org（组织名）：请在「用户名」字段填写 org');
  }
  const token = config.password ? resolvePassword(config.password) : undefined;
  // TLS 校验策略统一解析（默认严格校验；导入 CA / 显式放宽见 tls.ts）
  const tlsOptions = resolveTlsOptions(config, config.ssl);
  // agent 单独持引用以便 close 时销毁：keepAlive socket 不主动关会在反复建连/断开后累积句柄
  let tlsAgent: https.Agent | undefined;
  if (tlsOptions) {
    tlsAgent = new https.Agent({
      rejectUnauthorized: tlsOptions.rejectUnauthorized,
      ...(tlsOptions.ca ? { ca: tlsOptions.ca } : {}),
      ...(tlsOptions.cert ? { cert: tlsOptions.cert } : {}),
      ...(tlsOptions.key ? { key: tlsOptions.key } : {}),
      keepAlive: true,
      maxSockets: 10
    });
  }
  const client = new driver.InfluxDB({
    url: `${config.ssl ? 'https' : 'http'}://${normalizeHostField(config.host)}:${config.port}`,
    ...(token ? { token } : {}),
    // 查询超时：对齐 pg statement_timeout / clickhouse request_timeout（30s）
    timeout: QUERY_TIMEOUT_MS,
    // SSL 时按统一策略配置证书校验：官方客户端经 transportOptions 接受 node https.Agent
    ...(tlsAgent ? { transportOptions: { agent: tlsAgent } } : {})
  });
  const queryApi = client.getQueryApi(org);

  // 建连即探活：HTTP 无独立握手，首查校验可达性 / org / Token，失败在连接阶段暴露。
  // 探活失败时本函数直接 throw、close() 无对象可调，keepAlive agent 必须就地销毁，
  // 否则反复「测试连接」失败会累积 keepAlive 句柄
  try {
    await runFluxQuery(queryApi, PROBE_FLUX, 1, { userCancelled: false, cancellable: null });
  } catch (error) {
    tlsAgent?.destroy();
    throw error;
  }

  return {
    kind: 'influxdb',
    host: config.host,
    port: config.port,
    user: org,
    ssl: Boolean(config.ssl),
    tlsFingerprint: tlsOptionsFingerprint(tlsOptions),
    // 无持久连接概念（HTTP）：只回收本连接独占的 keepAlive agent
    close: async () => {
      tlsAgent?.destroy();
      tlsAgent = undefined;
    },
    ping: async () => {
      await runFluxQuery(client.getQueryApi(org), PROBE_FLUX, 1, {
        userCancelled: false,
        cancellable: null
      });
    },
    query: async (sql, _params, _options, cancelHooks) => {
      const state: FluxQueryState = { userCancelled: false, cancellable: null };
      // 注册到本次查询专属的取消通道（ops.ts 按 registry 条目定位），不用连接级单槽位。
      // cancellable 由驱动的 useCancellable 异步赋值：先到的取消置标记（complete 分支据此
      // reject「查询已取消」），后到的 cancel() 调用在查询结束后是空操作
      cancelHooks?.registerCancel(() => {
        state.userCancelled = true;
        state.cancellable?.cancel();
      });
      // 收集上限 = 行数上限 + 1（多查 1 行供 normalizeRows 判定 hasMore）
      const res = await runFluxQuery(queryApi, sql, QUERY_ROW_LIMIT + 1, state);
      // fields 取行对象键并集（Flux 多表结果列集可异构）
      return normalizeRows(res.rows, unionFields(res.rows));
    },
    listDatabases: async () => {
      const res = await runFluxQuery(queryApi, 'buckets()', BUCKETS_MAX, {
        userCancelled: false,
        cancellable: null
      });
      return res.rows
        .map((r) => String(r['name'] ?? ''))
        .filter(Boolean)
        .sort();
    },
    listTables: async (database) => {
      const res = await runFluxQuery(
        queryApi,
        fluxListMeasurements(database),
        MEASUREMENTS_MAX + 1,
        {
          userCancelled: false,
          cancellable: null
        }
      );
      const items = res.rows
        .map((r) => String(r['_value'] ?? ''))
        .filter(Boolean)
        .sort();
      // 列表截断必须显式回传（封顶 500 却无法区分「正好 500」与「被截了」是正确性问题）；
      // 多取的探针行只用于判定截断，不能混进返回结果（否则声明 500 却给出 501 条）
      return res.rows.length > MEASUREMENTS_MAX
        ? { items: items.slice(0, MEASUREMENTS_MAX), truncated: true }
        : items;
    }
  };
}
