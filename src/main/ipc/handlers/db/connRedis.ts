import { messageOf } from '@shared/utils';
import type { DbConnectionConfig } from '@shared/types';
import { loadDriver, resolvePassword, type ActiveConnection } from './util';
import { QUERY_ROW_LIMIT, toRows } from './serialize';

/** 创建 Redis 连接（ioredis）：按 db 编号维护独立客户端，避免 SELECT 状态串扰 */
export async function createRedisConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('redis') as {
    Redis: new (opts: Record<string, unknown>) => RedisInstance;
  };
  type RedisInstance = {
    connect: () => Promise<void>;
    quit: () => Promise<void>;
    disconnect: () => void;
    call: (cmd: string, ...args: unknown[]) => Promise<unknown>;
  };
  // 每个 db 一个独立连接（创建时固定 db 编号），彻底消除 SELECT n 并发交错读到错误库
  const clients = new Map<string, { client: RedisInstance; dead: boolean }>();
  // per-key 建连去重：并发首次访问同一 db（如树展开并发加载 db0~db3）只建一个 client——
  // 否则双方各自 connect 后后写的覆盖 Map，先建的 client socket 永远不关（对齐 index.ts connecting 模式）
  const connecting = new Map<string, Promise<RedisInstance>>();
  let closing = false;
  const getClient = async (db: string): Promise<RedisInstance> => {
    const key = String(Number(db) || 0);
    if (closing) throw new Error('Redis 连接已关闭');
    const entry = clients.get(key);
    // 断线后标记 dead 的 client 重建：retryStrategy 为 null 不自动重连，缓存断线 client 会让所有命令持续失败
    if (entry && !entry.dead) return entry.client;
    const inFlight = connecting.get(key);
    if (inFlight) return inFlight;
    const pending = createClient(key).finally(() => {
      connecting.delete(key);
    });
    connecting.set(key, pending);
    return pending;
  };
  const createClient = async (key: string): Promise<RedisInstance> => {
    // dead 重建场景：先摘除旧 entry，connect 成功后再放回（失败则下次走全新重建）
    clients.delete(key);
    const client = new driver.Redis({
      host: config.host,
      port: config.port,
      // Redis 6+ ACL 用户名：填写时使用非 default 用户；留空走默认认证
      username: config.user || undefined,
      password: config.password ? resolvePassword(config.password) : undefined,
      db: Number(key),
      lazyConnect: true,
      connectTimeout: 10_000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null
    });
    // 服务端断连等异步错误必须监听，否则 ioredis 抛 uncaughtException 崩溃主进程
    (client as unknown as { on: (ev: string, fn: (e: Error) => void) => void }).on(
      'error',
      (err: Error) => {
        console.error(
          `[redis] 连接错误（${config.name ?? config.host} db${key}）:`,
          err?.message ?? err
        );
        // 异步错误（服务端断开/网络中断）标记该 db client 失效，
        // 下次 getClient 时自动重建而非持续失败（与查询 catch 中的 dead 标记对齐）
        const entry = clients.get(key);
        if (entry) entry.dead = true;
      }
    );
    await client.connect();
    // 建连期间已将连接关闭：立即释放迟到的 client，不把它放回 clients 表
    if (closing) {
      client.disconnect();
      throw new Error('Redis 连接已关闭');
    }
    clients.set(key, { client, dead: false });
    return client;
  };
  // 立即建立 db0 真实连接：Redis 为懒连接，若服务端已关闭 connect() 在此抛错，
  // 避免 DB_TEST / 新建连接在服务端不可达时“假成功”
  await getClient('0');
  return {
    kind: 'redis',
    host: config.host,
    port: config.port,
    user: config.user,
    close: async () => {
      closing = true;
      // 排在已建立的 client 之前：等在途建连落定（它们会自行 disconnect），防止迟到 client 复活
      await Promise.allSettled([...connecting.values()]);
      for (const { client } of clients.values()) {
        try {
          await client.quit();
        } catch {
          client.disconnect();
        }
      }
      clients.clear();
    },
    ping: async () => {
      // 服务端关闭后连接条目仍在池中，但底层已断（status 'end'）：PING 会抛错，供重连时探测
      const client = await getClient('0');
      await client.call('PING');
    },
    query: async (cmd, params) => {
      // context（params[0]）= db 编号；缺省用 0
      const dbKey = String(params?.[0] ?? '0');
      const client = await getClient(dbKey);
      // 解析命令：支持引号包裹参数及 \" 转义（如 SET key "hello \"world\""）
      const tokens: string[] = [];
      const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(cmd.trim()))) {
        const raw = m[1] ?? m[2] ?? m[3] ?? '';
        // 还原转义（\" → "，\\ → \）
        const unescaped = raw.replace(/\\(.)/g, '$1');
        tokens.push(unescaped);
      }
      if (tokens.length === 0) return { fields: [], rows: [], rowCount: 0 };
      const name = tokens[0]!.toUpperCase();
      try {
        const raw = await client.call(name, ...tokens.slice(1));
        const normalized = toRows(raw);
        // 大 key 保护：结果超 QUERY_ROW_LIMIT 截断并标记 hasMore（与关系型一致），防打爆内存与 IPC 大包
        if (normalized.rows.length > QUERY_ROW_LIMIT) {
          return {
            fields: normalized.fields,
            rows: normalized.rows.slice(0, QUERY_ROW_LIMIT),
            // 与 normalizeRows 基准一致：rowCount 必须等于实际返回的 rows.length，
            // 否则展开 normalized 会把截断前的行数（如 1500）带给 UI，与 1000 行数据不符。
            rowCount: QUERY_ROW_LIMIT,
            hasMore: true
          };
        }
        return normalized;
      } catch (error) {
        // 连接类错误（断线/被服务端关闭）：标记该 db client 失效，下次操作自动重建而非持续失败
        if (/closed|ended|ECONNREFUSED|socket|connect/i.test(messageOf(error))) {
          const entry = clients.get(dbKey);
          if (entry) entry.dead = true;
        }
        throw error;
      }
    },
    listDatabases: async () => {
      // 服务器 CONFIG databases 决定 db 数（Redis 6+ 需 ACL 权限，失败回退默认 16 个）
      try {
        const client = await getClient('0');
        const res = (await client.call('CONFIG', 'GET', 'databases')) as [string, string][];
        const count = Number(res?.[0]?.[1]);
        if (Number.isFinite(count) && count > 0 && count <= 1024) {
          return Array.from({ length: count }, (_, i) => String(i));
        }
      } catch {
        // 权限不足 / 服务器不支持：回退默认 16 个 db
      }
      return Array.from({ length: 16 }, (_, i) => String(i));
    },
    listTables: async (database) => {
      // 目标 db 的独立客户端上直接 SCAN（无需 SELECT，无串扰）
      const client = await getClient(database);
      const keys: string[] = [];
      let cursor = '0';
      // key 展示上限：与 QUERY_ROW_LIMIT 量级一致，防超大库 SCAN 全量拉取冻结树/内存
      const MAX_KEYS = 2000;
      do {
        const [next, batch] = (await client.call('SCAN', cursor, 'COUNT', '500')) as [
          string,
          string[]
        ];
        keys.push(...batch);
        cursor = next;
      } while (cursor !== '0' && keys.length < MAX_KEYS);
      // 因上限提前停止且游标未归零 → 还有更多：返回截断标记（渲染层树提示仅显示前 N 个 key）
      if (keys.length >= MAX_KEYS && cursor !== '0') {
        return { items: keys, truncated: true };
      }
      return keys;
    }
  };
}
