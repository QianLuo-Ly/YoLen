import { ipcMain } from 'electron';
import {
  IpcChannels,
  type DbCreateResult,
  type DbDdlResult,
  type DbFieldsResult,
  type DbListResult,
  type DbTableCommentResult
} from '@shared/types';
import { connections } from './util';
import { friendlyDbError } from './errors';
import { adapterFor } from './adapters';
import { checkId, checkName, checkOptionalString } from './validate';

/**
 * 数据库元数据类 IPC 处理器：库/表/schema 列表、字段元数据、表注释、DDL、建库。
 * 本文件只做「取连接 → 按 kind 查适配器 → 调用」的薄分发；各类型的方言/系统表语义
 * 全部收敛在 adapters/（按协议族分组，见 adapterFor 注释）。
 * 连接生命周期（DB_CONNECT / DB_DISCONNECT 等）与执行类（DB_QUERY / DB_MONGO_WRITE / DB_ES_WRITE）
 * 分别在 db/index.ts 与 db/ops.ts。
 */
export function registerDbMetaHandlers(): void {
  ipcMain.handle(
    IpcChannels.DB_LIST_DATABASES,
    async (_event, id: string): Promise<DbListResult> => {
      const err = checkId(id);
      if (err) return { ok: false, items: [], error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, items: [], error: '连接未建立' };
      try {
        return { ok: true, items: await adapterFor(conn.kind).listDatabases(conn) };
      } catch (error) {
        return {
          ok: false,
          items: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_LIST_TABLES,
    async (_event, id: string, database: string): Promise<DbListResult> => {
      const err = checkId(id) ?? checkName(database, '数据库名');
      if (err) return { ok: false, items: [], error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, items: [], error: '连接未建立' };
      try {
        // Redis 键较多时适配器返回 { items, truncated } 携带截断标记（渲染层树提示仅显示前 N 个 key）
        const res = await adapterFor(conn.kind).listTables(conn, database);
        return Array.isArray(res)
          ? { ok: true, items: res }
          : { ok: true, items: res.items, truncated: res.truncated };
      } catch (error) {
        return {
          ok: false,
          items: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  // schema 列表（PostgreSQL / SQL Server 专用）：独立通道，可列出「无表的空 schema」；
  // 其余类型适配器返回空数组
  ipcMain.handle(
    IpcChannels.DB_LIST_SCHEMAS,
    async (_event, id: string, database: string): Promise<DbListResult> => {
      const err = checkId(id) ?? checkName(database, '数据库名');
      if (err) return { ok: false, items: [], error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, items: [], error: '连接未建立' };
      try {
        return { ok: true, items: await adapterFor(conn.kind).listSchemas(conn, database) };
      } catch (error) {
        return {
          ok: false,
          items: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_CREATE_DATABASE,
    async (_event, id: string, name: string): Promise<DbCreateResult> => {
      // 类型/长度/结构校验在前（name 可能非字符串，先校验再 trim）
      const err = checkId(id) ?? checkName(name, '数据库名');
      if (err) return { ok: false, error: err };
      const dbName = name.trim();
      // 非法字符（含空格与 /\\:?*"<>|）；数据库名上限 253（各引擎实际限制由服务端兜底）
      if (/[/\\:?*"<>| ]/.test(dbName)) {
        return { ok: false, error: '数据库名包含非法字符（不能含空格与 /\\:?*"<>|）' };
      }
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      try {
        await adapterFor(conn.kind).createDatabase(conn, dbName);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_RELEASE_DATABASE,
    async (_event, id: string, database: string): Promise<DbCreateResult> => {
      const err = checkId(id) ?? checkName(database, '数据库名');
      if (err) return { ok: false, error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, error: '连接未建立' };
      // 无跨库连接概念的类型（mysql/mssql/redis…）视为已释放：不给前端增加分支判断
      if (!conn.releaseDatabase) return { ok: true };
      try {
        await conn.releaseDatabase(database.trim());
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, conn.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_LIST_FIELDS,
    async (
      _event,
      id: string,
      database: string,
      table: string,
      schema?: string
    ): Promise<DbFieldsResult> => {
      const err =
        checkId(id) ??
        checkName(database, '数据库名') ??
        checkName(table, '表名') ??
        checkOptionalString(schema, 'schema 名', 253);
      if (err) return { ok: false, fields: [], error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, fields: [], error: '连接未建立' };
      try {
        // 非关系型适配器返回空数组（无字段元数据概念）
        return {
          ok: true,
          fields: await adapterFor(conn.kind).listFields(conn, database, table, schema)
        };
      } catch (error) {
        return {
          ok: false,
          fields: [],
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_GET_TABLE_COMMENT,
    async (
      _event,
      id: string,
      database: string,
      table: string,
      schema?: string
    ): Promise<DbTableCommentResult> => {
      const err =
        checkId(id) ??
        checkName(database, '数据库名') ??
        checkName(table, '表名') ??
        checkOptionalString(schema, 'schema 名', 253);
      if (err) return { ok: false, comment: '', error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, comment: '', error: '连接未建立' };
      try {
        // 无表注释概念的类型（非关系型 / SQLite）适配器返回空串
        return {
          ok: true,
          comment: await adapterFor(conn.kind).getTableComment(conn, database, table, schema)
        };
      } catch (error) {
        return {
          ok: false,
          comment: '',
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_GET_DDL,
    async (
      _event,
      id: string,
      database: string,
      table: string,
      schema?: string
    ): Promise<DbDdlResult> => {
      const err =
        checkId(id) ??
        checkName(database, '数据库名') ??
        checkName(table, '表名') ??
        checkOptionalString(schema, 'schema 名', 253);
      if (err) return { ok: false, sql: '', error: err };
      const conn = connections.get(id);
      if (!conn) return { ok: false, sql: '', error: '连接未建立' };
      try {
        // 非关系型适配器返回空串（无 DDL 概念）
        return {
          ok: true,
          sql: await adapterFor(conn.kind).getDdl(conn, database, table, schema)
        };
      } catch (error) {
        return {
          ok: false,
          sql: '',
          error: friendlyDbError(error, conn.kind)
        };
      }
    }
  );
}
