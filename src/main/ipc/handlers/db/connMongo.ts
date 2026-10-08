import type { DbConnectionConfig } from '@shared/types';
import { loadDriver, resolvePassword, type ActiveConnection } from './util';
import { isNamespaceExists } from './errors';
import { sanitize } from './serialize';

/** mongodb FindCursor 最小链式类型：maxTimeMS/skip/limit 均返回自身，支持连续链式调用 */
interface MongoFindCursor {
  maxTimeMS(ms: number): MongoFindCursor;
  skip(n: number): MongoFindCursor;
  limit(n: number): MongoFindCursor;
  toArray(): Promise<Record<string, unknown>[]>;
  /** 关闭游标（服务端随之中止本次查询；取消长查询用） */
  close(): Promise<void>;
}

/** 创建 MongoDB 连接：query 为 JSON 过滤器（params[0] = "db|collection"） */
export async function createMongoConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const driver = loadDriver('mongodb') as {
    MongoClient: new (
      uri: string,
      opts: Record<string, unknown>
    ) => {
      connect: () => Promise<void>;
      close: () => Promise<void>;
      db: (name?: string) => {
        listCollections: () => Promise<{ toArray: () => Promise<{ name: string }[]> }>;
        createCollection: (name: string) => Promise<unknown>;
        dropCollection: (name: string) => Promise<unknown>;
        dropDatabase: () => Promise<unknown>;
        collection: (name: string) => {
          find: (filter: Record<string, unknown>) => MongoFindCursor;
          insertMany: (docs: Record<string, unknown>[]) => Promise<{ insertedCount: number }>;
          replaceOne: (
            filter: Record<string, unknown>,
            doc: Record<string, unknown>
          ) => Promise<{ modifiedCount: number }>;
          deleteOne: (filter: Record<string, unknown>) => Promise<{ deletedCount: number }>;
        };
        admin: () => {
          listDatabases: () => Promise<{ databases: { name: string }[] }>;
        };
        command: (cmd: Record<string, unknown>) => Promise<unknown>;
      };
    };
    ObjectId: new (id?: string) => { toHexString: () => string };
  };
  const password = resolvePassword(config.password);
  // 仅当用户名与密码都非空时才拼认证段：
  // - 避免空用户名 + 密码产生 `:pass@` 无效 URI（驱动抛 MongoParseError）
  // - 避免用户名非空 + 空密码产生 `user:@` 空凭据段，向无认证服务器误发凭据触发 Authentication failed
  // - 服务器开启认证时用户需填写用户名和密码（表单已支持）
  const auth =
    config.user && password
      ? `${encodeURIComponent(config.user)}:${encodeURIComponent(password)}@`
      : '';
  const uri = `mongodb://${auth}${config.host}:${config.port}/`;
  const client = new driver.MongoClient(uri, {
    connectTimeoutMS: 10_000,
    serverSelectionTimeoutMS: 10_000,
    // 与 MySQL(30s)/PG/mssql 统一：慢查询 30s 后中断，避免无限挂起占住连接
    socketTimeoutMS: 30_000
  });
  await client.connect();
  /** 还原 _id → ObjectId：{ buffer: '0x…' }（旧序列化）、{$oid:'…'}（EJSON 标准）或 24 位 hex 字符串 */
  const toBsonId = (filter: Record<string, unknown>): Record<string, unknown> => {
    const id = filter._id;
    if (id && typeof id === 'object' && !Array.isArray(id)) {
      const obj = id as Record<string, unknown>;
      if (typeof obj['$oid'] === 'string' && /^[0-9a-fA-F]{24}$/.test(obj['$oid'])) {
        return { ...filter, _id: new driver.ObjectId(obj['$oid']) };
      }
      const buffer = obj.buffer;
      if (typeof buffer === 'string' && buffer.startsWith('0x')) {
        return { ...filter, _id: new driver.ObjectId(buffer.slice(2)) };
      }
    }
    if (typeof id === 'string' && /^[0-9a-fA-F]{24}$/.test(id)) {
      return { ...filter, _id: new driver.ObjectId(id) };
    }
    return filter;
  };
  /** 当前查询游标：取消长查询用（每次查询新建，settle 后按引用清理） */
  let activeCursor: MongoFindCursor | null = null;
  return {
    kind: 'mongodb',
    host: config.host,
    port: config.port,
    user: config.user,
    close: () => client.close(),
    ping: async () => {
      await client.db().command({ ping: 1 });
    },
    query: async (filterJson, params, options) => {
      const [dbName = '', collection = ''] = String(params?.[0] ?? '').split('|');
      if (!dbName || !collection) throw new Error('请选择集合后再查询');
      // _id 查询还原 ObjectId（与写路径 toBsonId 一致），否则按 _id 查文档永远匹配不到
      const filter = filterJson.trim()
        ? toBsonId(JSON.parse(filterJson) as Record<string, unknown>)
        : {};
      // 分页：每页 500，多取 1 条探测是否还有更多
      const offset = options?.offset ?? 0;
      const limit = 500;
      const cursor = client
        .db(dbName)
        .collection(collection)
        .find(filter)
        .maxTimeMS(30_000)
        .skip(offset)
        .limit(limit + 1);
      // 登记当前游标：cancelQuery 通过它中止查询（同一连接串行执行，单槽位足够）
      activeCursor = cursor;
      let docs: Record<string, unknown>[];
      try {
        docs = await cursor.toArray();
      } finally {
        // 按引用比对清理：前一次查询的 finally 不得抹掉后一次登记的游标
        if (activeCursor === cursor) activeCursor = null;
      }
      const hasMore = docs.length > limit;
      const page = docs.slice(0, limit);
      // 文档归一化：顶层字段并集为列
      const keys = new Set<string>();
      page.forEach((d) => Object.keys(d as Record<string, unknown>).forEach((k) => keys.add(k)));
      return {
        fields: [...keys],
        rows: page.map((d) => {
          const row: Record<string, unknown> = {};
          for (const k of keys) {
            row[k] = (d as Record<string, unknown>)[k];
          }
          // ObjectId 显示为 24 位 hex 字符串（而非 {buffer:'0x…'}），嵌套字段同样还原
          return sanitize(row, (v) =>
            v instanceof driver.ObjectId ? v.toHexString() : v
          ) as Record<string, unknown>;
        }),
        rowCount: page.length,
        hasMore
      };
    },
    /**
     * 取消当前查询：关闭游标（服务端随之中止该查询），连接保持可用。
     * MongoDB 没有语句级 kill，关闭游标是驱动提供的唯一中断手段。
     */
    cancelQuery: async () => {
      const cursor = activeCursor;
      if (!cursor) throw new Error('当前没有正在执行的查询');
      await cursor.close();
    },
    listDatabases: async () => {
      // admin() 是 Db 的方法（mongodb 驱动），MongoClient 无此方法
      const res = await client.db().admin().listDatabases();
      return res.databases.map((d) => d.name);
    },
    listTables: async (database) => {
      const res = await client.db(database).listCollections();
      const cols = await res.toArray();
      return cols.map((c) => c.name);
    },
    // MongoDB 无显式建库：创建首个集合即隐式创建数据库（集合名 init 作占位，可后删）
    createDatabase: async (name) => {
      try {
        await client.db(name).createCollection('init');
      } catch (error) {
        if (isNamespaceExists(error)) {
          throw new Error(`数据库「${name}」已存在`, { cause: error });
        }
        throw error;
      }
    },
    // MongoDB 文档/集合/库写操作：insert / update（整体替换）/ delete / 集合与库管理
    mongoWrite: async (op, dbName, collectionName, payload) => {
      if (op === 'dropDatabase') {
        await client.db(dbName).dropDatabase();
        return { count: 0 };
      }
      if (op === 'createCollection') {
        try {
          await client.db(dbName).createCollection(collectionName);
        } catch (error) {
          if (isNamespaceExists(error)) {
            throw new Error(`集合「${collectionName}」已存在`, { cause: error });
          }
          throw error;
        }
        return { count: 0 };
      }
      if (op === 'dropCollection') {
        await client.db(dbName).dropCollection(collectionName);
        return { count: 0 };
      }
      const col = client.db(dbName).collection(collectionName);
      if (op === 'insert') {
        const docs = (Array.isArray(payload) ? payload : [payload]) as Record<string, unknown>[];
        const res = await col.insertMany(docs);
        return { count: res.insertedCount };
      }
      if (op === 'update') {
        // 渲染层约定 payload = { _id, doc }（与 ES 分支一致）；_id 还原 ObjectId 后作 filter
        const { _id, doc } = payload as { _id: unknown; doc: Record<string, unknown> };
        // 整体替换（replaceOne）：编辑时删除的字段真正移除，而不是 $set 合并残留；
        // _id 不可变，剥掉 replacement 内 _id 避免 ImmutableFieldError
        const replacement = { ...doc };
        delete replacement['_id'];
        const res = await col.replaceOne(toBsonId({ _id }), replacement);
        return { count: res.modifiedCount };
      }
      const res = await col.deleteOne(toBsonId(payload as Record<string, unknown>));
      return { count: res.deletedCount };
    }
  };
}
