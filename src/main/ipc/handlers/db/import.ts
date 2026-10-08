import { ipcMain } from 'electron';
import {
  dbKindCapabilities,
  IpcChannels,
  type DbImportRequest,
  type DbImportResult
} from '@shared/types';
import { isTrustedSender } from '../../trust';
import { connections } from './util';
import { friendlyDbError } from './errors';
import { checkImportRequest, SQLITE_IMPORT_ROWS_MAX } from './validate';
import {
  buildDeleteAllStatement,
  buildImportStatements,
  clampBatchSize,
  effectiveColumns,
  importTableRef,
  importTransaction,
  IMPORT_BATCH_DEFAULT,
  projectRow,
  supportsMultiRowInsert
} from './importSql';

/**
 * 数据导入 IPC 处理器（CSV / Excel 导入向导的写入端）。
 *
 * 职责边界：**行数据已在渲染层解析**，主进程只负责把行分批参数化写入目标表——
 * 这样既不让整个文件内容经 IPC 传递，也避免逐行 IPC 往返（§5.5）。
 *
 * 写入语义：单事务（非 ClickHouse）+ 按 batchSize 分批；任一批失败即 ROLLBACK，
 * 返回 { ok:false, inserted:0, done:<已写入批的行数> }，让用户知道数据可能部分落库。
 */
export function registerDbImportHandlers(): void {
  ipcMain.handle(
    IpcChannels.DB_IMPORT_ROWS,
    async (event, request: DbImportRequest): Promise<DbImportResult> => {
      if (!isTrustedSender(event)) return { ok: false, inserted: 0, error: '拒绝访问：来源不可信' };
      // §5.2 五项校验（类型 / 长度 / 范围 / 白名单 / 结构）
      const invalid = checkImportRequest(request);
      if (invalid) return { ok: false, inserted: 0, error: invalid };

      const conn = connections.get(request.connectionId);
      if (!conn) return { ok: false, inserted: 0, error: '连接未建立，请先连接数据库' };
      const kind = conn.kind;
      // 仅关系型支持导入（redis / mongodb / es 无表结构语义）
      if (dbKindCapabilities(kind).family !== 'relational') {
        return { ok: false, inserted: 0, error: `当前连接类型（${kind}）不支持数据导入` };
      }
      const columns = effectiveColumns(request.mappings);
      if (columns.length === 0) return { ok: false, inserted: 0, error: '至少需要映射一列' };
      // SQLite 同步 WASM + 每批整库导出落盘：收紧单次行数上限（见 validate.ts 常量注释）
      if (kind === 'sqlite' && request.rows.length > SQLITE_IMPORT_ROWS_MAX) {
        return {
          ok: false,
          inserted: 0,
          error: `SQLite 单次导入上限 ${SQLITE_IMPORT_ROWS_MAX} 行（同步引擎，请分批导入）`
        };
      }

      const tableRef = importTableRef(kind, request.database ?? '', request.schema ?? '', request.table);
      const txn = importTransaction(kind);
      const multiRow = supportsMultiRowInsert(kind);
      const batchSize = clampBatchSize(request.batchSize ?? IMPORT_BATCH_DEFAULT);
      // 已完成批次的行数（失败时用于提示「已写入 N 行」，语义为已执行到该位置）
      let done = 0;

      try {
        if (txn.begin) await conn.query(txn.begin);
      } catch (error) {
        return { ok: false, inserted: 0, error: friendlyDbError(error, kind) };
      }

      try {
        if (request.mode === 'truncate') {
          // truncate 已在 UI 二次确认；此处按方言清空（见 importSql.buildDeleteAllStatement 注释）
          await conn.query(buildDeleteAllStatement(kind, tableRef));
        }
        for (let i = 0; i < request.rows.length; i += batchSize) {
          const slice = request.rows.slice(i, i + batchSize);
          const values = slice.map((row) => projectRow(request.mappings, row));
          const statements = buildImportStatements(kind, tableRef, columns, values, multiRow);
          for (const stmt of statements) {
            await conn.query(stmt.sql, stmt.params);
          }
          done += slice.length;
          // 让出事件循环：大批量导入时保持主进程可响应（其它 IPC / 进度），避免长时间独占
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (txn.commit) await conn.query(txn.commit);
        return { ok: true, inserted: request.rows.length };
      } catch (error) {
        // 任一批失败：回滚整个事务（ClickHouse 无事务，回滚语句为 null，已写入行无法撤销）
        if (txn.rollback) await conn.query(txn.rollback).catch(() => undefined);
        return { ok: false, inserted: 0, done, error: friendlyDbError(error, kind) };
      }
    }
  );
}
