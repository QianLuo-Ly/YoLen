import { ipcMain } from 'electron';
import {
  IpcChannels,
  type DbQueryOptions,
  type DbQueryResult,
  type EsWriteResult,
  type MongoWriteOp,
  type MongoWriteResult
} from '@shared/types';
import { connections } from './util';
import { friendlyDbError } from './errors';
import {
  checkEsPayload,
  checkId,
  checkMongoPayload,
  checkName,
  checkOffset,
  checkOptionalString,
  checkSql
} from './validate';

/**
 * 数据库执行类 IPC 处理器：SQL 查询与 MongoDB/Elasticsearch 文档写操作。
 * 元数据类（列表/字段/DDL 等）在 db/meta.ts，连接生命周期在 db/index.ts。
 * 全部入参过 §5.2 五项校验（类型/长度/范围/白名单/结构），失败返回结构化错误不抛错。
 */

/** MongoDB 写操作白名单（未知值直接拒绝，避免误入删除分支） */
const MONGO_OPS = new Set<MongoWriteOp>([
  'insert',
  'update',
  'delete',
  'createCollection',
  'dropCollection',
  'dropDatabase'
]);

/** Elasticsearch 写操作白名单 */
const ES_OPS = new Set(['insert', 'update', 'delete', 'deleteIndex']);

export function registerDbOpsHandlers(): void {
  // MongoDB 文档写操作：insert / update / delete（渲染层从集合视图调用）
  ipcMain.handle(
    IpcChannels.DB_MONGO_WRITE,
    async (
      _event,
      id: string,
      op: MongoWriteOp,
      db: string,
      collection: string,
      payload: unknown
    ): Promise<MongoWriteResult> => {
      const err =
        checkId(id) ??
        (typeof op !== 'string' || !MONGO_OPS.has(op) ? `不支持的操作类型：${String(op)}` : null) ??
        checkName(db, '数据库名') ??
        checkName(collection, '集合名') ??
        checkMongoPayload(String(op), payload);
      if (err) return { ok: false, error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      if (!conn.mongoWrite) return { ok: false, error: '当前连接类型不支持文档写入' };
      try {
        const { count } = await conn.mongoWrite(op, db, collection, payload);
        return { ok: true, count };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  // Elasticsearch 文档写操作：index / update / delete（渲染层从索引视图调用）
  ipcMain.handle(
    IpcChannels.DB_ES_WRITE,
    async (
      _event,
      id: string,
      op: 'insert' | 'update' | 'delete' | 'deleteIndex',
      index: string,
      payload: unknown
    ): Promise<EsWriteResult> => {
      const err =
        checkId(id) ??
        (typeof op !== 'string' || !ES_OPS.has(op) ? `不支持的操作类型：${String(op)}` : null) ??
        checkName(index, '索引名') ??
        checkEsPayload(String(op), payload);
      if (err) return { ok: false, error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      if (!conn.esWrite) return { ok: false, error: '当前连接类型不支持文档写入' };
      try {
        const { count } = await conn.esWrite(op, index, payload);
        return { ok: true, count };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_QUERY,
    async (
      _event,
      id: string,
      sql: string,
      context?: string,
      options?: DbQueryOptions
    ): Promise<DbQueryResult> => {
      // SQL 5MB / context 1MB / offset 范围 / sessionId 长度 / options 结构（§5.2 类型 + 长度 + 范围 + 结构）
      const optionsInvalid =
        options !== undefined &&
        options !== null &&
        (typeof options !== 'object' || Array.isArray(options));
      const err =
        checkId(id) ??
        checkSql(sql) ??
        checkOptionalString(context, '查询上下文') ??
        (optionsInvalid ? '查询选项不合法' : null) ??
        checkOffset(options?.offset) ??
        checkOptionalString(options?.sessionId, '会话 id', 253);
      if (err) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          error: err
        };
      }
      const conn = connections.get(id);
      if (!conn) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          error: '未连接数据库'
        };
      }
      const start = Date.now();
      try {
        // context：非关系型查询上下文（mongodb = "db|collection"，es = index，redis/mysql/pg 忽略）
        const result = await conn.query(sql, context ? [context] : undefined, options);
        return { ok: true, ...result, durationMs: Date.now() - start };
      } catch (error) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: Date.now() - start,
          // 统一走 friendlyDbError 脱敏（剥离 URL 式凭据，防错误信息泄漏用户名/密码）
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );
}
