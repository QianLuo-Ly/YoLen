import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { messageOf } from '@shared/utils';
import { QUERY_ROW_LIMIT, sanitize } from '../serialize';
import type {
  SqliteExecResult,
  SqliteQueryResult,
  SqliteWorkerInit,
  SqliteWorkerMessage,
  SqliteWorkerRequest
} from './protocol';

/**
 * SQLite worker 线程入口。
 *
 * 只做一件事：把 sql.js 的全部同步调用关在这个线程里，主进程永远不被阻塞。
 * 进出都只有 `postMessage`，不共享任何对象（两个 isolate）。
 *
 * 为什么请求必须**串行**处理：sql.js 的 `run/prepare` 是同步的，但 `persist` 里的
 * `db.export()` 之后要 `await writeFile`——一旦 await，下一条消息的回调就会插进来，
 * 在「导出到一半」的内存库上继续执行写操作，落盘的文件与内存状态直接对不上。
 * 所以这里用一条 promise 链把所有请求排成队，语义上等价于原来主进程里的同步执行。
 */

interface SqlJsStatement {
  bind: (params: unknown[]) => boolean;
  step: () => boolean;
  getAsObject: () => Record<string, unknown>;
  /** 列名：0 行结果集同样可得（行对象为空时只能靠它给出表头） */
  getColumnNames: () => string[];
  free: () => void;
}

interface SqlJsDatabase {
  close: () => void;
  /** sql.js 的 run 不返回受影响行数（返回数据库内部对象），写影响数须用 getRowsModified() */
  run: (sql: string, params?: unknown[]) => void;
  /** 最近一次 INSERT/UPDATE/DELETE 影响的行数 */
  getRowsModified: () => number;
  exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>;
  prepare: (sql: string) => SqlJsStatement;
  export: () => Uint8Array;
}

interface SqlJsModule {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

/** 发消息回主线程（parentPort 在 worker 入口里必然存在，null 只可能在主线程误 import） */
function send(message: SqliteWorkerMessage): void {
  parentPort?.postMessage(message);
}

/**
 * 加载 sql.js 模块。
 *
 * 用 createRequire 以驱动目录为解析基座，与主进程 drivers/install.ts 的加载方式一致：
 * 驱动是运行时直装到 userData/drivers 的，不在应用 bundle 里。
 * `locateFile` 显式给绝对路径——默认实现依赖模块自身的 __dirname，路径推导绕两道弯，
 * 这里直接把 wasm 钉死在包内 dist 目录，省得哪天被 bundler 的路径改写坑到。
 */
function loadSqlJs(
  driverDir: string
): (config?: { locateFile?: (file: string) => string }) => Promise<SqlJsModule> {
  const req = createRequire(join(driverDir, '__yolen_sqlite_worker.cjs'));
  const pkgDir = join(driverDir, 'sql.js');
  const mod = req('sql.js') as unknown;
  if (typeof mod !== 'function') return () => Promise.resolve(mod as SqlJsModule);
  const init = mod as (config?: { locateFile?: (file: string) => string }) => Promise<SqlJsModule>;
  return (config) => init({ ...config, locateFile: (file) => join(pkgDir, 'dist', file) });
}

/** 内存库导出并原子写回文件 */
async function persistDatabase(db: SqlJsDatabase, filePath: string): Promise<void> {
  const data = db.export();
  const tmpPath = join(
    dirname(filePath),
    `.${basename(filePath)}.tmp-${process.pid}-${Date.now()}`
  );
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, filePath);
  } catch (error) {
    // 落盘失败清理临时文件，不留垃圾；原文件未被触碰（rename 未执行或失败时）
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** 读路径：prepare + step 逐行取，与 QUERY_ROW_LIMIT 上限 */
function runQuery(db: SqlJsDatabase, sql: string, params: unknown[]): SqliteQueryResult {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    // 列名从 statement 取而不是从行对象收集：`WHERE 1=0` 这类 0 行结果集没有行对象，
    // 收集法会得到空 fields，前端表格连表头都渲染不出来（只剩「执行成功 0 行」）。
    const fields = stmt.getColumnNames();
    const rows: Record<string, unknown>[] = [];
    // 行数上限：与关系型驱动（QUERY_ROW_LIMIT = 1000）一致，
    // 防大表全量拉取冻结内存/UI（sql.js 全内存运行，大结果集代价更高）
    // 长度判断必须在左：&& 短路求值，若把 step() 放左侧，每轮会先消耗一行再判断上限，
    // 恰好 QUERY_ROW_LIMIT+1 行时第 LIMIT+1 行被 step 掉却不入 rows，
    // 随后的 hasMore 探测取到的是第 LIMIT+2 行（不存在）→ 误报 hasMore=false 且静默丢行。
    while (rows.length < QUERY_ROW_LIMIT && stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    // 是否还有更多：上限处再探测一次（与 mysql/pg 的 normalizeRows hasMore 语义一致）
    const hasMore = rows.length >= QUERY_ROW_LIMIT && stmt.step();
    // sanitize 放在 worker 内做：BLOB/超长文本的截断在这里完成，
    // 跨线程只传已经压到 64KB 以内的单元格，避免大结果集在两线程间整体复制一遍
    return {
      fields,
      rows: sanitize(rows) as Record<string, unknown>[],
      rowCount: rows.length,
      hasMore
    };
  } finally {
    // 异常路径也必须释放 statement，否则 sql.js 的 WASM 内存持续泄漏
    stmt.free();
  }
}

/** 写路径：run + 影响行数 */
function runExec(db: SqlJsDatabase, sql: string, params: unknown[]): SqliteExecResult {
  db.run(sql, params);
  // sql.js 的 db.run 不返回 { changes }（返回数据库内部对象），
  // 正确 API 是 getRowsModified()（最近一次 INSERT/UPDATE/DELETE 影响的行数）
  return { rowCount: db.getRowsModified() };
}

async function main(): Promise<void> {
  const { driverDir, filePath } = workerData as SqliteWorkerInit;

  let db: SqlJsDatabase;
  try {
    const driver = await loadSqlJs(driverDir)();
    // 文件不存在（新建库）时传 undefined：sql.js 会建一个空内存库
    const data = existsSync(filePath) ? await readFile(filePath) : undefined;
    db = new driver.Database(data);
  } catch (error) {
    send({ kind: 'init-error', error: messageOf(error) });
    return;
  }

  send({ kind: 'ready' });

  // 串行队列：每条请求彻底结算之后才处理下一条（见文件头注释）
  let chain: Promise<void> = Promise.resolve();
  parentPort?.on('message', (msg: SqliteWorkerRequest) => {
    chain = chain.then(async () => {
      try {
        switch (msg.type) {
          case 'query':
            send({
              kind: 'reply',
              id: msg.id,
              ok: true,
              result: runQuery(db, msg.sql, msg.params)
            });
            return;
          case 'exec':
            send({
              kind: 'reply',
              id: msg.id,
              ok: true,
              result: runExec(db, msg.sql, msg.params)
            });
            return;
          case 'transaction': {
            // sql.js 的 db.export() 会关闭数据库并回滚活动事务，故事务控制单独成消息，
            // 事务内只走 exec/query，直到 COMMIT 成功后由主线程发一次 persist 落盘
            const sql = msg.op === 'begin' ? 'BEGIN' : msg.op === 'commit' ? 'COMMIT' : 'ROLLBACK';
            db.run(sql);
            send({ kind: 'reply', id: msg.id, ok: true });
            return;
          }
          case 'persist':
            await persistDatabase(db, filePath);
            send({ kind: 'reply', id: msg.id, ok: true });
            return;
          case 'listTables': {
            const res = db.exec(
              `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name <> 'sqlite_sequence' ORDER BY name`
            );
            const tables = res.length ? res[0].values.map((row) => String(row[0])) : [];
            send({ kind: 'reply', id: msg.id, ok: true, result: tables });
            return;
          }
          case 'close': {
            // 关闭前将内存数据库写回文件；落盘失败不阻断关闭，但必须回传 ok:false 让主线程感知，
            // 静默报 ok:true 等于把用户改动丢失伪装成成功
            let failure: unknown;
            try {
              await persistDatabase(db, filePath);
            } catch (error) {
              failure = error;
            }
            db.close();
            if (failure) send({ kind: 'reply', id: msg.id, ok: false, error: messageOf(failure) });
            else send({ kind: 'reply', id: msg.id, ok: true });
            return;
          }
        }
      } catch (error) {
        send({ kind: 'reply', id: msg.id, ok: false, error: messageOf(error) });
      }
    });
  });
}

void main();
