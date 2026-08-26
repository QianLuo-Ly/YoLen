import { ipcMain } from 'electron';
import {
  IpcChannels,
  type DbQueryOptions,
  type DbQueryResult,
  type EsWriteResult,
  type MongoWriteOp,
  type MongoWriteResult
} from '@shared/types';
import { connections, friendlyDbError } from './util';

/**
 * 数据库执行类 IPC 处理器：SQL 查询与 MongoDB/Elasticsearch 文档写操作。
 * 元数据类（列表/字段/DDL 等）在 db/meta.ts，连接生命周期在 db/index.ts。
 */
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
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      if (!conn.mongoWrite) return { ok: false, error: '当前连接类型不支持文档写入' };
      if (!db || !collection) return { ok: false, error: '缺少数据库/集合' };
      // op 白名单：未知值直接拒绝，避免误入删除分支
      const MONGO_OPS = new Set([
        'insert',
        'update',
        'delete',
        'createCollection',
        'dropCollection',
        'dropDatabase'
      ]);
      if (!MONGO_OPS.has(op)) return { ok: false, error: `不支持的操作类型：${op}` };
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
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      if (!conn.esWrite) return { ok: false, error: '当前连接类型不支持文档写入' };
      if (!index) return { ok: false, error: '缺少索引名' };
      // op 白名单：未知值直接拒绝，避免误入删除分支
      const ES_OPS = new Set(['insert', 'update', 'delete', 'deleteIndex']);
      if (!ES_OPS.has(op)) return { ok: false, error: `不支持的操作类型：${op}` };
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
