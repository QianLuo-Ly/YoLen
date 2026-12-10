import { ipcMain } from 'electron';
import {
  IpcChannels,
  type DbQueryOptions,
  type DbQueryResult,
  type EsWriteResult,
  type MongoWriteOp,
  type MongoWriteResult
} from '@shared/types';
import { messageOf } from '@shared/utils';
import { isTrustedSender } from '../../security/trust';
import {
  connections,
  createQueryCancel,
  findRunningQuery,
  importingConnections,
  QueryCancelNotApplicable,
  registerRunningQuery,
  unregisterRunningQuery
} from './util';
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
 * 全部入参过五项校验（类型/长度/范围/白名单/结构），失败返回结构化错误不抛错。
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
      event,
      id: string,
      sql: string,
      context?: string,
      options?: DbQueryOptions
    ): Promise<DbQueryResult> => {
      if (!isTrustedSender(event)) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          error: '拒绝访问：来源不可信'
        };
      }
      // SQL 5MB / context 1MB / offset 范围 / sessionId 长度 / options 结构（类型 + 长度 + 范围 + 结构）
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
        checkOptionalString(options?.sessionId, '会话 id', 253) ??
        checkOptionalString(options?.database, '目标库', 253) ??
        checkOptionalString(options?.cancelKey, '取消标识', 128);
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
      // 数据导入进行中：导入事务与用户查询共用连接（见 util.importingConnections 注释）
      if (importingConnections.has(id)) {
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs: 0,
          error: '该连接正在导入数据，请等待导入完成后再执行查询'
        };
      }
      // 登记运行中查询：取消通道据连接 id + 发起方标识定位并中断本次查询。
      // 渲染层是否展示「取消」按钮由 shared 的 CANCELABLE_DB_KINDS 决定。
      // 取消回调按查询隔离（单槽位缺陷修复，语义见 createQueryCancel 注释）。
      const entry = registerRunningQuery(id, undefined, options?.cancelKey);
      let queryCancel: (() => void | Promise<void>) | undefined;
      entry.cancel = createQueryCancel({
        id,
        entry,
        getQueryCancel: () => queryCancel,
        connectionCancel: conn.cancelQuery?.bind(conn)
      });
      const start = Date.now();
      try {
        // context：非关系型查询上下文（mongodb = "db|collection"，es = index，redis/mysql/pg 忽略）
        const result = await conn.query(sql, context ? [context] : undefined, options, {
          registerCancel: (cancel) => {
            queryCancel = cancel;
          }
        });
        return { ok: true, ...result, durationMs: Date.now() - start };
      } catch (error) {
        const durationMs = Date.now() - start;
        // 用户主动中断：返回中性结果（cancelled 标记），渲染层显示「已取消」而非红色失败
        if (entry.cancelled) {
          return {
            ok: false,
            fields: [],
            rows: [],
            rowCount: 0,
            durationMs,
            cancelled: true,
            error: '查询已取消'
          };
        }
        return {
          ok: false,
          fields: [],
          rows: [],
          rowCount: 0,
          durationMs,
          // 统一走 friendlyDbError 脱敏（剥离 URL 式凭据，防错误信息泄漏用户名/密码）
          error: friendlyDbError(error, conn.kind)
        };
      } finally {
        // 按条目引用注销：本次查询结束不得影响后续登记的新查询
        unregisterRunningQuery(id, entry);
      }
    }
  );

  // 中断正在执行的查询（按连接 + 发起方定位）。
  // 不支持中断的类型（Redis 无单命令撤销）返回明确提示，而非静默失败。
  // 注意 SQLite 的中断有副作用：终止 worker 线程，连接随之失效需重连（见 shared 的类型清单注释）。
  ipcMain.handle(
    IpcChannels.DB_CANCEL_QUERY,
    async (event, id: string, owner?: string): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      const err = checkId(id) ?? checkOptionalString(owner, '取消标识', 128);
      if (err) return { ok: false, error: err };
      // 带发起方标识时精确取消该视图的查询；无标识回退队首（服务端当前语句）
      const entry = findRunningQuery(id, owner);
      if (!entry) {
        return { ok: false, error: owner ? '该查询已结束' : '当前没有正在执行的查询' };
      }
      // 类型收窄（RunningQuery.cancel 为可选字段）：生产路径上 entry.cancel 恒为
      // createQueryCancel 的返回值，实际不会命中此分支
      if (!entry.cancel) return { ok: false, error: '该数据库类型不支持中断查询' };
      // 幂等：已受理过取消请求（第一次中断已下发、查询尚未结算）时直接返回成功。
      // 否则重复点「取消」会再次调用中断回调（如已关闭的 cursor 再 close 抛错），
      // 撤销 cancelled 标记，把「用户取消」误报成「执行失败」。
      if (entry.cancelled) return { ok: true };
      // 先置取消标记再下发中断：查询的 catch 分支据此把「中断导致的驱动报错」识别为「已取消」
      entry.cancelled = true;
      try {
        await entry.cancel();
        return { ok: true };
      } catch (error) {
        // 中断未生效（查询已结束 / 仍在驱动排队）：撤销标记并如实说明，不能报「已取消」
        entry.cancelled = false;
        if (error instanceof QueryCancelNotApplicable) return { ok: false, error: error.message };
        // 中断指令本身失败（如另开的取消连接握手不上）：撤销标记，让原查询按真实错误返回
        return { ok: false, error: `中断失败：${messageOf(error)}` };
      }
    }
  );
}
