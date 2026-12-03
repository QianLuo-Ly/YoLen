import { ipcMain } from 'electron';
import {
  dbKindCapabilities,
  IpcChannels,
  type DbImportRequest,
  type DbImportResult
} from '@shared/types';
import { isTrustedSender } from '../../security/trust';
import { connections, importingConnections, type ActiveConnection, type DbImportTx } from './util';
import { friendlyDbError } from './errors';
import { checkImportRequest, SQLITE_IMPORT_ROWS_MAX } from './validate';
import {
  buildDeleteAllStatement,
  buildImportStatements,
  clampBatchSizeFor,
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
 *
 * 事务实现按连接能力分发：mssql 实现 beginTransaction（pool.transaction() 绑定同一
 * 物理连接——pool.request() 的文本 BEGIN/COMMIT 会各落各的连接，事务语义失效）；
 * 其余单连接方言沿用 importTransaction 的控制语句走 conn.query。
 * 导入期间 importingConnections 挡住同连接 DB_QUERY（见 util.ts 注释），
 * 并对第二个导入直接拒绝（见 handler 内互斥注释）。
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
      // 并发导入互斥：同一连接的第二个导入会隐式提交第一个导入的未提交语句
      // （单连接文本事务方言），此后任一方的 ROLLBACK 返回「未写入」都与磁盘真实
      // 状态矛盾。校验 + 登记必须在任何 await 之前同步完成，否则两个并发 handler
      // 都能通过检查（先到的还在 beginTransaction await 中，Set 尚未登记）
      if (importingConnections.has(request.connectionId)) {
        return { ok: false, inserted: 0, error: '该连接正在执行数据导入，请等待完成后再试' };
      }
      importingConnections.add(request.connectionId);
      try {
        return await runDbImport(conn, request);
      } finally {
        importingConnections.delete(request.connectionId);
      }
    }
  );
}

/** 执行单次导入（同连接互斥已由调用方登记，本函数只负责事务与分批写入） */
async function runDbImport(
  conn: ActiveConnection,
  request: DbImportRequest
): Promise<DbImportResult> {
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

  const tableRef = importTableRef(
    kind,
    request.database ?? '',
    request.schema ?? '',
    request.table
  );
  const txn = importTransaction(kind);
  const multiRow = supportsMultiRowInsert(kind);
  // 批大小 = 入参 clamp + 按列数二次钳制（单条语句参数数 ≈ 行数×列数，低于驱动上限）
  const batchSize = clampBatchSizeFor(
    kind,
    columns.length,
    request.batchSize ?? IMPORT_BATCH_DEFAULT
  );
  // 已完成批次的行数（失败时用于提示「已写入 N 行」，语义为已执行到该位置）
  let done = 0;

  // 目标库上下文（仅 PostgreSQL 使用）：跨库导入必须把语句路由到该库的辅助连接，
  // 否则 INSERT 会落到主连接所在库（表名相同就静默写错地方）
  const dbOptions = request.database ? { database: request.database } : undefined;
  let tx: DbImportTx | null = null;
  if (conn.beginTransaction) {
    try {
      tx = await conn.beginTransaction();
    } catch (error) {
      return { ok: false, inserted: 0, error: friendlyDbError(error, kind) };
    }
  } else if (txn.begin) {
    try {
      await conn.query(txn.begin, undefined, dbOptions);
    } catch (error) {
      return { ok: false, inserted: 0, error: friendlyDbError(error, kind) };
    }
  }
  // 事务内语句执行器：能力事务走绑定连接；文本事务直接 conn.query（单连接，语义等价）
  const exec: (sql: string, params?: unknown[]) => Promise<void> = tx
    ? tx.query
    : async (sql, params) => {
        await conn.query(sql, params, dbOptions);
      };

  try {
    if (request.mode === 'truncate') {
      // truncate 已在 UI 二次确认；此处按方言清空（见 importSql.buildDeleteAllStatement 注释）
      await exec(buildDeleteAllStatement(kind, tableRef));
    }
    for (let i = 0; i < request.rows.length; i += batchSize) {
      const slice = request.rows.slice(i, i + batchSize);
      const values = slice.map((row) => projectRow(request.mappings, row));
      const statements = buildImportStatements(kind, tableRef, columns, values, multiRow);
      for (const stmt of statements) {
        await exec(stmt.sql, stmt.params);
      }
      done += slice.length;
      // 让出事件循环：大批量导入时保持主进程可响应（其它 IPC / 进度），避免长时间独占
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (tx) await tx.commit();
    else if (txn.commit) await conn.query(txn.commit, undefined, dbOptions);
    return { ok: true, inserted: request.rows.length };
  } catch (error) {
    // 任一批失败：回滚整个事务（ClickHouse 无事务，回滚语句为 null，已写入行无法撤销）
    if (tx) await tx.rollback().catch(() => undefined);
    else if (txn.rollback)
      await conn.query(txn.rollback, undefined, dbOptions).catch(() => undefined);
    return { ok: false, inserted: 0, done, error: friendlyDbError(error, kind) };
  }
}
