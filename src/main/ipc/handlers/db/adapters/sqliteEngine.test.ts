import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { ActiveConnection } from '../util';
import { adapterFor } from './index';
import initSqlJs, { type SqlJsDatabase } from 'sql.js';

/**
 * SQLite 真实引擎集成测试：用 sql.js（devDependencies 中的官方驱动，与运行时直装同版本族）
 * 创建真实的内存数据库，把 adapter 的 query 接到真实引擎上执行——
 * 验证 sqlite 适配器的 pragma_table_info / sqlite_master 等 SQL 在真实引擎上的行为，
 * 这是没有真实服务器条件下最接近端到端的验证（SQLite 为文件型，无服务端依赖）。
 * 类型声明见同目录 sqljs.d.ts。
 */

/**
 * wasm 定位：兼容两种运行环境——
 * - tsc 编译视角（tsconfig.node.json 为 CJS 输出，__dirname 可用，import.meta 被禁）；
 * - vitest 运行时（ESM，__dirname 不存在，以进程 cwd 作为 createRequire 解析基座）。
 */
const require = createRequire(
  typeof __dirname === 'string'
    ? join(__dirname, '__require.cjs')
    : join(process.cwd(), '__require.cjs')
);

let sqlJsPromise: ReturnType<typeof initSqlJs> | null = null;
/** 单例加载 sql.js（locateFile 指向 node_modules 内真实 wasm 文件） */
function loadSqlJs(): ReturnType<typeof initSqlJs> {
  sqlJsPromise ??= initSqlJs({
    locateFile: (file) => require.resolve(`sql.js/dist/${file}`)
  });
  return sqlJsPromise;
}

/** 镜像 connSqlite 的驱动级实现：SELECT/WITH/EXPLAIN/PRAGMA 走 prepare 流式读，其余走 run */
function createSqliteConn(db: SqlJsDatabase): ActiveConnection {
  const conn: ActiveConnection = {
    kind: 'sqlite',
    close: async () => db.close(),
    query: async (sql: string) => {
      const trimmed = sql.trim().toLowerCase();
      const readsRows =
        trimmed.startsWith('select') ||
        trimmed.startsWith('with') ||
        trimmed.startsWith('explain') ||
        trimmed.startsWith('pragma');
      if (readsRows) {
        const stmt = db.prepare(sql);
        try {
          const rows: Record<string, unknown>[] = [];
          const keys = new Set<string>();
          while (stmt.step()) {
            const row = stmt.getAsObject();
            rows.push(row);
            Object.keys(row).forEach((k) => keys.add(k));
          }
          return { fields: [...keys], rows, rowCount: rows.length };
        } finally {
          stmt.free();
        }
      }
      db.run(sql);
      return { fields: [], rows: [], rowCount: db.getRowsModified() };
    }
  } as unknown as ActiveConnection;
  // 镜像 connSqlite 的驱动级方法（SQLite 文件即库，库层固定 main；表含视图、排除 sqlite_sequence）
  (conn as { listDatabases?: unknown }).listDatabases = async () => ['main'];
  (conn as { listTables?: unknown }).listTables = async () => {
    const res = db.exec(
      `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name <> 'sqlite_sequence' ORDER BY name`
    );
    if (!res.length) return [];
    return res[0].values.map((row) => String(row[0]));
  };
  return conn;
}

async function makeDb() {
  const SQL = await loadSqlJs();
  const db = new SQL.Database();
  // 真实建表 + 插入（驱动级语义，非 mock）
  db.run(
    `CREATE TABLE users (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT NOT NULL,
       age INTEGER,
       note VARCHAR(50) DEFAULT 'guest'
     )`
  );
  db.run(`INSERT INTO users (name, age) VALUES ('alice', 30), ('bob', 25)`);
  return { db, conn: createSqliteConn(db) };
}

describe('sqlite adapter × 真实 sql.js 引擎（集成）', () => {
  it('listDatabases：文件即库，库层固定 main', async () => {
    const { conn } = await makeDb();
    await expect(adapterFor('sqlite').listDatabases(conn)).resolves.toEqual(['main']);
  });

  it('listTables：真实引擎列出表与视图（排除 sqlite_sequence）', async () => {
    const { db, conn } = await makeDb();
    db.run(`CREATE VIEW v_users AS SELECT name FROM users`);
    await expect(adapterFor('sqlite').listTables(conn, '')).resolves.toEqual(['users', 'v_users']);
  });

  it('listFields：pragma_table_info 真实结果 → 主键/自增/类型归一', async () => {
    const { conn } = await makeDb();
    const fields = await adapterFor('sqlite').listFields(conn, '', 'users');
    expect(fields.map((f) => f.name)).toEqual(['id', 'name', 'age', 'note']);
    expect(fields[0]).toMatchObject({
      name: 'id',
      type: 'INTEGER',
      isPrimary: true,
      primaryOrder: 1,
      isAutoIncrement: true
    });
    expect(fields[1]).toMatchObject({ name: 'name', type: 'TEXT', isPrimary: false });
    expect(fields[3]).toMatchObject({ name: 'note', type: 'VARCHAR(50)' });
  });

  it('getDdl：sqlite_master 返回真实建表语句', async () => {
    const { conn } = await makeDb();
    const ddl = await adapterFor('sqlite').getDdl(conn, '', 'users');
    expect(ddl).toContain('CREATE TABLE users');
    expect(ddl).toContain('id INTEGER PRIMARY KEY AUTOINCREMENT');
    expect(ddl.endsWith(';')).toBe(true);
  });

  it('getTableComment：SQLite 无表注释概念 → 空串', async () => {
    const { conn } = await makeDb();
    await expect(adapterFor('sqlite').getTableComment(conn, '', 'users')).resolves.toBe('');
  });

  it('真实链路：INSERT 经连接执行后 SELECT 能读回（引擎状态贯穿 adapter 调用）', async () => {
    const { conn } = await makeDb();
    const insert = await conn.query(`INSERT INTO users (name, age) VALUES ('carol', 40)`);
    expect(insert.rowCount).toBe(1);
    const select = await conn.query(`SELECT name FROM users ORDER BY age`);
    expect(select.rows.map((r) => r['name'])).toEqual(['bob', 'alice', 'carol']);
    // 同一连接上 adapter 的字段元数据仍可用
    const fields = await adapterFor('sqlite').listFields(conn, '', 'users');
    expect(fields).toHaveLength(4);
  });
});
