import { readFile, writeFile } from 'fs/promises';
import { existsSync, statSync } from 'fs';
import { resolve, dirname, isAbsolute } from 'path';
import type { DbConnectionConfig } from '@shared/types';
import { loadDriver, sanitize, type ActiveConnection } from './util';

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
 */
interface SqlJsDatabase {
  close: () => void;
  run: (sql: string, params?: unknown[]) => { changes: number };
  exec: (sql: string) => Array<{
    columns: string[];
    values: unknown[][];
  }>;
  prepare: (
    sql: string
  ) => {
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

/** 创建 SQLite 连接：文件路径作为 database，全部数据在内存中操作，写入后持久化 */
export async function createSqliteConnection(config: DbConnectionConfig): Promise<ActiveConnection> {
  const rawPath = config.filePath?.trim();
  if (!rawPath) throw new Error('SQLite 连接缺少文件路径');

  // 路径安全校验：规范化为绝对路径，拒绝明显的路径穿越
  const filePath = isAbsolute(rawPath) ? rawPath : resolve(rawPath);
  // 防止路径穿越到敏感目录（仅做基本检查；Electron 沙箱已限制文件访问范围）
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.includes('..')) {
    throw new Error(`SQLite 文件路径不允许包含路径穿越（..）：${rawPath}`);
  }

  // 文件不存在时检查父目录是否可写（提前报错而非等到首次写入才失败）
  if (!existsSync(filePath)) {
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
      } catch {
        // 持久化失败不阻断关闭（文件可能被外部删除/锁定）
      }
      db.close();
    },
    ping: async () => {
      db.exec('SELECT 1');
    },
    query: async (sql, params) => {
      const trimmed = sql.trim().toLowerCase();
      const isSelect = trimmed.startsWith('select') || trimmed.startsWith('with');
      const isExplain = trimmed.startsWith('explain');
      if (isSelect || isExplain) {
        const stmt = db.prepare(sql);
        stmt.bind((params ?? []) as unknown[]);
        const rows: Record<string, unknown>[] = [];
        const keys = new Set<string>();
        while (stmt.step()) {
          const row = stmt.getAsObject();
          rows.push(row);
          Object.keys(row).forEach((k) => keys.add(k));
        }
        stmt.free();
        return {
          fields: [...keys],
          rows: sanitize(rows) as Record<string, unknown>[],
          rowCount: rows.length
        };
      }
      const res = db.run(sql, (params ?? []) as unknown[]);
      // 写操作后持久化到文件（SQLite 在内存中运行，显式保存避免数据丢失）
      await persistSqlite(db, filePath);
      return { fields: [], rows: [], rowCount: res.changes ?? 0 };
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
      `SQLite 驱动加载失败：${error instanceof Error ? error.message : String(error)}。请确认 sql.js 已正确安装（WASM 文件需与主模块同目录）。`,
      { cause: error }
    );
  }
}

/** 把内存数据库写回文件 */
async function persistSqlite(db: SqlJsDatabase, filePath: string): Promise<void> {
  const data = db.export();
  await writeFile(filePath, data);
}
