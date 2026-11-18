import type { DbConnectionConfig } from '@shared/types';
import { loadDriver, resolvePassword, type ActiveConnection } from './util';
import { isEsAlreadyExists } from './errors';
import { sanitize } from './serialize';

/** 创建 Elasticsearch 连接：query 为 DSL body JSON（params[0] = index） */
export async function createEsConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('es') as {
    Client: new (opts: Record<string, unknown>) => {
      close: () => Promise<void>;
      ping: () => Promise<unknown>;
      search: (
        opts: {
          index?: string;
          body?: Record<string, unknown>;
          size?: number;
          from?: number;
        },
        /** 传输层选项：signal 属于这里，放第一个参数会被序列化进 body 导致 ES 400 */
        options?: { signal?: AbortSignal }
      ) => Promise<{
        hits: { hits: Array<{ _index: string; _id: string; _source: Record<string, unknown> }> };
        /** 聚合（aggs）桶结果：DSL 含 aggs 时透传 */
        aggregations?: Record<string, unknown>;
      }>;
      cat: {
        indices: (opts: Record<string, unknown>) => Promise<Array<{ index?: string }>>;
      };
      indices: {
        create: (opts: { index: string }) => Promise<unknown>;
        delete: (opts: { index: string }) => Promise<unknown>;
      };
      index: (opts: {
        index: string;
        id?: string;
        document: Record<string, unknown>;
      }) => Promise<unknown>;
      update: (opts: {
        index: string;
        id: string;
        doc: Record<string, unknown>;
      }) => Promise<unknown>;
      delete: (opts: { index: string; id: string }) => Promise<unknown>;
    };
  };
  // host 可能已含协议/端口（如 https://es.example.com:9243），避免重复拼接
  const base = config.host.trim().startsWith('http')
    ? config.host.trim()
    : `http://${config.host.trim()}`;
  let node: string;
  try {
    const u = new URL(base);
    if (!u.port) u.port = String(config.port || 9200);
    node = u.toString().replace(/\/$/, '');
  } catch {
    // 解析失败回退简单拼接
    node = `${base}:${config.port}`;
  }
  const password = resolvePassword(config.password);
  const client = new driver.Client({
    node,
    auth: config.user ? { username: config.user, password } : undefined,
    // 与 MySQL / PG / Redis / MongoDB 统一：连接超时 10s
    requestTimeout: 10_000
  });
  try {
    await client.ping();
  } catch (error) {
    // 探测失败时释放新建的连接（含 keep-alive agent），避免反复测试连接累积句柄
    await client.close().catch(() => undefined);
    throw error;
  }
  return {
    kind: 'es',
    host: config.host,
    port: config.port,
    user: config.user,
    close: () => client.close(),
    ping: async () => {
      await client.ping();
    },
    query: async (dslJson, params, options, cancelHooks) => {
      const index = String(params?.[0] ?? '');
      if (!index) throw new Error('请选择索引后再查询');
      const body = dslJson.trim()
        ? (JSON.parse(dslJson) as Record<string, unknown>)
        : { query: { match_all: {} } };
      // 分页：每页 200，多取 1 条探测是否还有更多
      const offset = options?.offset ?? 0;
      const size = 200;
      // 每次查询独占一个中断控制器：abort 时客户端断开该请求，不影响其他并发查询。
      // 注册到本次查询专属的取消通道（ops.ts 按 registry 条目定位），不用连接级单槽位
      const abort = new AbortController();
      cancelHooks?.registerCancel(() => abort.abort());
      // signal 必须放第二个参数（TransportRequestOptions）：放第一个参数会被序列化进
      // 请求 body → ES 返回 400 parsing_exception「Unknown key for a START_OBJECT in [signal]」。
      const res = await client.search(
        { index, body, from: offset, size: size + 1 },
        { signal: abort.signal }
      );
      const hasMore = res.hits.hits.length > size;
      const hits = res.hits.hits.slice(0, size);
      const keys = new Set<string>(['_id']);
      hits.forEach((h) => Object.keys(h._source ?? {}).forEach((k) => keys.add(k)));
      return {
        fields: [...keys],
        rows: hits.map((h) => {
          const src = h._source ?? {};
          const row: Record<string, unknown> = { _id: h._id };
          for (const k of keys) {
            if (k !== '_id') row[k] = src[k];
          }
          return sanitize(row) as Record<string, unknown>;
        }),
        // 聚合 DSL（aggs）的桶结果透传展示，避免被静默丢弃
        aggregations: res.aggregations
          ? (sanitize(res.aggregations) as Record<string, unknown>)
          : undefined,
        rowCount: hits.length,
        hasMore
      };
    },
    listDatabases: async () => {
      const res = await client.cat.indices({ format: 'json' });
      return res
        .map((r) => r.index ?? '')
        .filter((name) => name && !name.startsWith('.'))
        .sort();
    },
    // ES 的「库」即索引：新建索引即建库
    createDatabase: async (name) => {
      try {
        await client.indices.create({ index: name });
      } catch (error) {
        if (isEsAlreadyExists(error)) {
          throw new Error(`索引「${name}」已存在`, { cause: error });
        }
        throw error;
      }
    },
    // ES 文档/索引写操作：insert / update / delete / deleteIndex
    esWrite: async (op, index, payload) => {
      if (op === 'deleteIndex') {
        await client.indices.delete({ index });
        return { count: 0 };
      }
      if (op === 'insert') {
        const doc = { ...(payload as Record<string, unknown>) };
        // 文档中可带 _id 指定文档 id；其余字段作为文档体
        const id = typeof doc['_id'] === 'string' ? doc['_id'] : undefined;
        delete doc['_id'];
        await client.index({ index, id, document: doc });
        return { count: 1 };
      }
      if (op === 'update') {
        // 渲染层约定 payload = { _id, doc }；_id 是 ES 文档 id（元数据字段）
        const { _id, doc } = payload as { _id: string; doc: Record<string, unknown> };
        // 全量替换（client.index）：编辑框展示的是整文档，删除字段后旧值不应残留
        // （update+doc 是字段级合并，会保留已删除的字段）
        const body = { ...doc };
        delete body['_id'];
        await client.index({ index, id: _id, document: body });
        return { count: 1 };
      }
      const { _id } = payload as { _id: string };
      await client.delete({ index, id: _id });
      return { count: 1 };
    }
  };
}
