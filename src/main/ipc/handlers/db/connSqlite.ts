import { readFile, writeFile, rename, rm } from 'fs/promises';
import { existsSync, statSync } from 'fs';
import { resolve, dirname, basename, isAbsolute, join } from 'path';
import type { DbConnectionConfig } from '@shared/types';
import { loadDriver, type ActiveConnection } from './util';
import { QUERY_ROW_LIMIT, sanitize } from './serialize';
import { messageOf } from '@shared/utils';

/**
 * SQLite 驱动（sql.js 纯 JS/WASM 实现）。
 *
 * 架构限制（sql.js 设计决定，非 YoLen 实现）：
 * - 全内存运行：数据库文件在连接时完整加载到内存，关闭时写回磁盘。
 *   大文件（>100MB）会占用大量内存，不适合生产级大数据场景。
 * - 单连接独占：同一 .db 文件的多个连接各自持有独立内存副本，
 *   A 连接的写入对 B 连接不可见，直到 B 重新连接重新加载文件。
 *   建议对同一 SQLite 文件只保持一个活跃连接。
 * - 写后持久化：每次写操作和关闭连接时都会将内存数据库导出写回文件。
 * - 无超时中断：sql.js 为同步 WASM 执行，无法像 mysql/pg 那样设置语句超时。
 *   极端查询（如无限递归 CTE）会阻塞主进程直至执行完成，请在 SQL 控制台谨慎执行。
 */
interface SqlJsDatabase {
  close: () => void;
  /** sql.js 的 run 不返回受影响行数（返回数据库内部对象），写影响数须用 getRowsModified() */
  run: (sql: string, params?: unknown[]) => void;
  /** 最近一次 INSERT/UPDATE/DELETE 影响的行数 */
  getRowsModified: () => number;
  exec: (sql: string) => Array<{
    columns: string[];
    values: unknown[][];
  }>;
  prepare: (sql: string) => {
    bind: (params: unknown[]) => boolean;
    step: () => boolean;
    getAsObject: () => Record<string, unknown>;
    get: () => unknown[];
    free: () => void;
  };
  export: () => Uint8Array;
}

interface SqlJsModule {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

/**
 * 判定 `WITH ...` 语句的主语句是否为写操作（写 CTE）。
 *
 * 不能用 `/\b(insert|update|...)\b/` 整体匹配：CTE 正文、列名、字符串字面量里出现
 * 这些词（`msg LIKE '%delete%'`、`inserted_at`）会造成误判，把合法读 CTE 送进 db.run
 * （结果被丢弃还触发无谓落盘）。做法：先剥掉注释与字符串/引号字面量，再对 CTE 的
 * 括号组做配平扫描——跳过每个 `name [(cols)] AS (...)` 平衡组，首个组外的关键字即主语句。
 */
export function isWriteCteStatement(sql: string): boolean {
  const s = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
  const start = s.search(/\S/);
  if (start === -1 || !/^with\b/i.test(s.slice(start))) return false;
  let depth = 0;
  let sawGroup = false; // 已完整越过至少一个 `(...)` 平衡组
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) sawGroup = true;
    } else if (depth === 0 && sawGroup && !/\s/.test(c)) {
      // 括号组外首个非空白字符：逗号 = 还有下一个 CTE，其余即主语句关键字
      if (c === ',') {
        sawGroup = false;
        continue;
      }
      return /^(insert|update|delete|replace)\b/i.test(s.slice(i));
    }
  }
  return false; // 结构异常（未闭合等）按读路径处理，保持旧行为
}

/** 创建 SQLite 连接：文件路径作为 database，全部数据在内存中操作，写入后持久化 */
export async function createSqliteConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  const rawPath = config.filePath?.trim();
  if (!rawPath) throw new Error('SQLite 连接缺少文件路径');

  // 路径安全校验：规范化为绝对路径，拒绝明显的路径穿越。
  // 按路径段精确匹配 '..'（而非 includes('..')）：避免误伤 C:\my..dir\db.db 这类合法目录名
  const filePath = isAbsolute(rawPath) ? rawPath : resolve(rawPath);
  if (filePath.split(/[\\/]/).includes('..')) {
    throw new Error(`SQLite 文件路径不允许包含路径穿越（..）：${rawPath}`);
  }

  // 路径存在性检查：
  // - 路径不存在：检查父目录是否存在（提前报错而非等到首次写入才失败）
  // - 路径存在：必须是普通文件（目录/设备文件 readFile 会抛 EISDIR，需给出明确提示）
  if (existsSync(filePath)) {
    let isFile = false;
    try {
      isFile = statSync(filePath).isFile();
    } catch {
      // stat 失败（权限/设备错误）由后续 readFile 自然报错
    }
    if (!isFile) {
      throw new Error(`SQLite 路径不是数据库文件（指向目录或特殊设备）：${filePath}`);
    }
  } else {
    const parentDir = dirname(filePath);
    try {
      statSync(parentDir);
    } catch {
      throw new Error(`SQLite 文件的父目录不存在：${parentDir}`);
    }
  }

  const driver = (await loadSqliteDriver()) as SqlJsModule;
  const data = existsSync(filePath) ? await readFile(filePath) : undefined;
  const db = new driver.Database(data);

  return {
    kind: 'sqlite',
    host: filePath,
    // SQLite 无端口概念， port 复用为 0
    port: 0,
    close: async () => {
      // 关闭前将内存数据库写回文件，避免用户编辑后断开连接丢失未保存的修改
      try {
        await persistSqlite(db, filePath);
      } catch (error) {
        // 持久化失败不阻断关闭（文件可能被外部删除/锁定），但必须留痕——静默吞掉 = 用户改动丢失无感知
        console.error(`[sqlite] 关闭前持久化失败（${filePath}）:`, messageOf(error));
      }
      db.close();
    },
    ping: async () => {
      db.exec('SELECT 1');
    },
    query: async (sql, params) => {
      const trimmed = sql.trim().toLowerCase();
      const isExplain = trimmed.startsWith('explain');
      // WITH ... INSERT/UPDATE/DELETE 是**写语句**（写 CTE），必须走 db.run 落盘——
      // 只按前缀 startsWith('with') 判读会把写 CTE 当查询执行后跳过持久化，改动静默丢失
      const isSelect =
        !isExplain &&
        (trimmed.startsWith('select') || (trimmed.startsWith('with') && !isWriteCteStatement(sql)));
      if (isSelect || isExplain) {
        const stmt = db.prepare(sql);
        try {
          stmt.bind((params ?? []) as unknown[]);
          const rows: Record<string, unknown>[] = [];
          const keys = new Set<string>();
          // 行数上限：与关系型驱动（QUERY_ROW_LIMIT = 1000）一致，
          // 防大表全量拉取冻结内存/UI（sql.js 全内存运行，大结果集代价更高）
          // 长度判断必须在左：&& 短路求值，若把 step() 放左侧，每轮会先消耗一行再判断上限，
          // 恰好 QUERY_ROW_LIMIT+1 行时第 LIMIT+1 行被 step 掉却不入 rows，
          // 随后的 hasMore 探测取到的是第 LIMIT+2 行（不存在）→ 误报 hasMore=false 且静默丢行。
          while (rows.length < QUERY_ROW_LIMIT && stmt.step()) {
            const row = stmt.getAsObject();
            rows.push(row);
            Object.keys(row).forEach((k) => keys.add(k));
          }
          // 是否还有更多：上限处再探测一次（与 mysql/pg 的 normalizeRows hasMore 语义一致）
          const hasMore = rows.length >= QUERY_ROW_LIMIT && stmt.step();
          return {
            fields: [...keys],
            rows: sanitize(rows) as Record<string, unknown>[],
            rowCount: rows.length,
            hasMore
          };
        } finally {
          // 异常路径也必须释放 statement，否则 sql.js 的 WASM 内存持续泄漏
          stmt.free();
        }
      }
      db.run(sql, (params ?? []) as unknown[]);
      // 写操作后持久化到文件（SQLite 在内存中运行，显式保存避免数据丢失）
      await persistSqlite(db, filePath);
      // 受影响行数：sql.js 的 db.run 不返回 { changes }（返回数据库内部对象），
      // 正确 API 是 getRowsModified()（最近一次 INSERT/UPDATE/DELETE 影响的行数）
      return { fields: [], rows: [], rowCount: db.getRowsModified() };
    },
    listDatabases: async () => {
      // SQLite 文件即数据库；侧栏「库」层展示固定主库名 main
      return ['main'];
    },
    listTables: async () => {
      const res = db.exec(
        `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name <> 'sqlite_sequence' ORDER BY name`
      );
      if (!res.length) return [];
      return res[0].values.map((row) => String(row[0]));
    },
    createDatabase: async () => {
      // SQLite 建库即创建/打开文件，已在连接时完成；这里只刷新文件句柄
      await persistSqlite(db, filePath);
    }
  };
}

/** 加载 sql.js 驱动（CJS 入口返回 Promise 化的 init 结果） */
async function loadSqliteDriver(): Promise<unknown> {
  try {
    const mod = loadDriver('sqlite');
    // sql.js CJS 入口 exports 一个函数，调用后返回 { Database }
    if (typeof mod === 'function') {
      return (mod as () => Promise<unknown>)();
    }
    return mod;
  } catch (error) {
    throw new Error(
      `SQLite 驱动加载失败：${messageOf(error)}。请确认 sql.js 已正确安装（WASM 文件需与主模块同目录）。`,
      { cause: error }
    );
  }
}

/**
 * 把内存数据库写回文件。
 *
 * 必须原子写（同目录临时文件 + rename）：这是用户的真实 .db 文件，
 * 直接 writeFile 覆盖时写一半崩溃/断电 = 库文件永久损坏——数据库工具最不能踩的雷。
 * 同目录保证 rename 不跨卷（跨卷 rename 会退化为 copy，失去原子性）。
 */
async function persistSqlite(db: SqlJsDatabase, filePath: string): Promise<void> {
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
