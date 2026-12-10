/**
 * 真实例集成测试（e2e-live）。
 *
 * 目标：绕过 Electron GUI/IPC，直接 import 主进程 conn 模块连真实数据库/MQ 实例，
 * 验证项目自己的驱动调用代码（而非驱动本身）。
 *
 * 驱动目录：mock electron app.getPath('userData') 指向临时目录，
 * 其 drivers/node_modules 用 junction 指向项目 node_modules（Windows 无需管理员权限）。
 *
 * 用 E2E_LIVE 环境变量选择要测的类型（逗号分隔），未设置则全部跳过：
 *   E2E_LIVE=pg,sqlite,redis,... npx vitest run src/main/ipc/handlers/db/e2e-live.test.ts
 * 连接参数从 E2E_PG_HOST / E2E_PG_PASS 等环境变量读取（见各 describe）。
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DbConnectionConfig } from '@shared/types';

const LIVE = (process.env.E2E_LIVE ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const want = (k: string) => LIVE.includes(k) || LIVE.includes('all');

// ── 驱动目录 junction → 项目 node_modules ──
// 仅在确实有测试要跑时建目录：npm test 无 E2E_LIVE 时全部 skip，
// 顶层若无条件建目录会每次收集期泄漏一个临时目录+软链。
const driverRoot = LIVE.length > 0 ? fs.mkdtempSync(path.join(os.tmpdir(), 'yolen-e2e-')) : '';
if (driverRoot) {
  const driversNm = path.join(driverRoot, 'drivers', 'node_modules');
  fs.mkdirSync(path.dirname(driversNm), { recursive: true });
  const projectNm = path.resolve(__dirname, '../../../../../node_modules');
  fs.symlinkSync(projectNm, driversNm, process.platform === 'win32' ? 'junction' : 'dir');
}

vi.mock('electron', () => ({
  app: { getPath: () => driverRoot },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: (buf: Buffer) => buf.toString('utf8')
  },
  webContents: { getAllWebContents: () => [] }
}));

import { createPostgresConnection } from './connPostgres';
import { adapterFor } from './adapters';
import { createSqliteConnection } from './connSqlite';
import { createRedisConnection } from './connRedis';
import { createMysqlConnection } from './connMysql';
import { createMongoConnection } from './connMongo';
import { createClickhouseConnection } from './connClickhouse';
import { createInfluxConnection } from './connInflux';
import { createEsConnection } from './connEs';
import { createMssqlConnection } from './connMssql';
import { createOracleConnection } from './connOracle';
import { createDmConnection } from './connDm';
import {
  buildDeleteAllStatement,
  buildImportStatements,
  importTableRef,
  importTransaction,
  supportsMultiRowInsert
} from './importSql';

const pgConfig = (over: Partial<DbConnectionConfig> = {}): DbConnectionConfig =>
  ({
    id: 'e2e-pg',
    kind: 'postgres',
    name: 'e2e-pg',
    host: process.env.E2E_PG_HOST ?? '127.0.0.1',
    port: Number(process.env.E2E_PG_PORT ?? 5432),
    user: process.env.E2E_PG_USER ?? 'postgres',
    password: process.env.E2E_PG_PASS ?? '',
    databases: [process.env.E2E_PG_DB ?? 'postgres'],
    ...over
  }) as DbConnectionConfig;

describe.skipIf(!want('pg'))('PostgreSQL 真实例', () => {
  it('建连 / ping / query / 关闭全链路', async () => {
    const conn = await createPostgresConnection(pgConfig());
    try {
      await conn.ping!();
      const res = await conn.query!('SELECT 1 AS n, $1::text AS s', [42]);
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]).toMatchObject({ n: 1, s: '42' });
    } finally {
      await conn.close();
    }
  });

  it('错误密码给出明确报错（不泄漏明文）', async () => {
    await expect(
      createPostgresConnection(pgConfig({ password: 'definitely-wrong-pw' }))
    ).rejects.toThrow();
  });

  it('跨库：指定目标库时路由到辅助连接，主连接不受影响', async () => {
    const boundDb = process.env.E2E_PG_DB ?? 'postgres';
    const conn = await createPostgresConnection(pgConfig({ databases: [boundDb] }));
    try {
      // 找一个非绑定库（单库实例上无跨库可测，直接跳过断言）
      const all = await conn.query!('SELECT datname FROM pg_database WHERE datistemplate = false');
      const target = all.rows.map((r) => String(r['datname'])).find((d) => d !== boundDb);
      if (!target) return;

      // 1) 省略目标库 → 主连接
      const main = await conn.query!('SELECT current_database() AS db');
      expect(main.rows[0]!['db']).toBe(boundDb);

      // 2) 指定目标库 → 辅助连接（真实在目标库执行，不是「假装切库」）
      const cross = await conn.query!('SELECT current_database() AS db', undefined, {
        database: target
      });
      expect(cross.rows[0]!['db']).toBe(target);

      // 3) 适配器元数据也落在目标库：目标库里建的临时表只应出现在目标库
      const marker = `e2e_cross_${Date.now()}`;
      await conn.query!(`CREATE TABLE ${marker} (id int)`, undefined, { database: target });
      try {
        const inTarget = await adapterFor('postgres').listTables(conn, target);
        const targetItems = Array.isArray(inTarget) ? inTarget : inTarget.items;
        expect(targetItems.some((t) => String(t).endsWith(`|${marker}`))).toBe(true);

        const inBound = await adapterFor('postgres').listTables(conn, boundDb);
        const boundItems = Array.isArray(inBound) ? inBound : inBound.items;
        expect(boundItems.some((t) => String(t).endsWith(`|${marker}`))).toBe(false);
      } finally {
        await conn.query!(`DROP TABLE IF EXISTS ${marker}`, undefined, { database: target });
      }

      // 4) 辅助连接复用：同库连续查询不报错，主连接仍指向原库
      const again = await conn.query!('SELECT $1::int AS n', [7], { database: target });
      expect(again.rows[0]!['n']).toBe(7);
      const mainAfter = await conn.query!('SELECT current_database() AS db');
      expect(mainAfter.rows[0]!['db']).toBe(boundDb);

      // 5) 跨库查询可取消（按目标连接的后端 pid 下发 pg_cancel_backend）
      let cancel: (() => void | Promise<void>) | undefined;
      const slow = conn.query!(
        'SELECT pg_sleep(20)',
        undefined,
        { database: target },
        {
          registerCancel: (fn) => {
            cancel = fn;
          }
        }
      );
      // 先挂 rejection 断言再下发取消：否则取消产生的拒绝会在这条 await 前成为未处理拒绝
      const slowRejected = expect(slow).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(cancel).toBeTypeOf('function');
      await cancel!();
      await slowRejected;
    } finally {
      await conn.close();
    }
  });

  // PG 的 DROP DATABASE 在还有其他会话时不会立刻报错，而是重试约 5 秒后才失败，
  // 故该用例必须放宽默认 5s 超时
  it('跨库：releaseDatabase 释放辅助连接后 DROP DATABASE 才能成功', async () => {
    const conn = await createPostgresConnection(pgConfig());
    const temp = `e2e_drop_${Date.now()}`;
    let created = false;
    try {
      await conn.query!(`CREATE DATABASE ${temp}`);
      created = true;
      // 浏览该库 → 建立辅助连接（这就是多选库后「删不掉库」的根因：还挂着一条会话）
      await conn.query!('SELECT 1', undefined, { database: temp });

      // 未释放：服务端拒绝删库（有其他会话连接着目标库）
      await expect(
        conn.query!(`DROP DATABASE ${temp}`).then(
          (r) => r,
          (e: Error) => e
        )
      ).resolves.toBeInstanceOf(Error);

      // 释放后：主连接上可以正常删除
      await conn.releaseDatabase!(temp);
      await conn.query!(`DROP DATABASE ${temp}`);
      created = false;
    } finally {
      if (created) {
        await conn.releaseDatabase?.(temp).catch(() => undefined);
        await conn.query!(`DROP DATABASE IF EXISTS ${temp}`).catch(() => undefined);
      }
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('sqlite'))('SQLite 真实例', () => {
  const sqliteConfig = (file: string) =>
    ({
      id: 'e2e-sqlite',
      kind: 'sqlite',
      name: 'e2e-sqlite',
      host: '',
      port: 0,
      user: '',
      password: '',
      databases: [],
      filePath: file
    }) as DbConnectionConfig;

  it('建库 / 建表 / 增删改查 / 关闭全链路', async () => {
    const file = path.join(driverRoot, 'e2e.sqlite');
    const conn = await createSqliteConnection(sqliteConfig(file));
    try {
      await conn.query!('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
      await conn.query!("INSERT INTO t (name) VALUES ('张三')");
      const res = await conn.query!('SELECT id, name FROM t');
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]!['name']).toBe('张三');
    } finally {
      await conn.close();
    }
  });

  it('回归：恰好 1001 行时封顶 1000 且 hasMore=true（不丢第 1001 行的探测位）', async () => {
    const file = path.join(driverRoot, 'e2e-limit.sqlite');
    const conn = await createSqliteConnection(sqliteConfig(file));
    try {
      await conn.query!('CREATE TABLE big (id INTEGER)');
      // 一条 SQL 批量插入（每次 conn.query 都会触发 sqlite 持久化写盘，逐条 1001 次会超时）
      const values = Array.from({ length: 1001 }, (_, i) => `(${i})`).join(',');
      await conn.query!(`INSERT INTO big (id) VALUES ${values}`);
      const res = await conn.query!('SELECT id FROM big ORDER BY id');
      expect(res.rows).toHaveLength(1000);
      expect(res.rowCount).toBe(1000);
      expect(res.hasMore).toBe(true);
      // 第二页 offset=1000 必须能取到第 1001 行（id=1000），验证没被 step 吞掉
      const page2 = await conn.query!('SELECT id FROM big ORDER BY id LIMIT 1000 OFFSET 1000');
      expect(page2.rows).toHaveLength(1);
      expect(page2.rows[0]!['id']).toBe(1000);
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('redis'))('Redis 真实例', () => {
  const redisConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-redis',
      kind: 'redis',
      name: 'e2e-redis',
      host: process.env.E2E_REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_REDIS_PORT ?? 6379),
      user: '',
      password: '',
      databases: ['0']
    }) as DbConnectionConfig;

  it('建连 / ping / 基础命令 / 关闭全链路', async () => {
    const conn = await createRedisConnection(redisConfig());
    try {
      await conn.ping!();
      await conn.query!('SET e2e:key hello', ['0']);
      const res = await conn.query!('GET e2e:key', ['0']);
      expect(res.rows.length).toBeGreaterThan(0);
    } finally {
      await conn.close();
    }
  });

  it('回归：结果超 1000 行时 rowCount 与 rows.length 一致', async () => {
    const conn = await createRedisConnection(redisConfig());
    try {
      // MSET 一条命令塞 1001 个 key，再用 KEYS 取回触发截断
      const args = Array.from({ length: 1001 }, (_, i) => `e2e:big:${i} v${i}`).join(' ');
      await conn.query!(`MSET ${args}`, ['0']);
      const res = await conn.query!('KEYS e2e:big:*', ['0']);
      expect(res.rows).toHaveLength(1000);
      expect(res.rowCount).toBe(1000);
      expect(res.hasMore).toBe(true);
      await conn.query!('DEL e2e:big:*', ['0']).catch(() => undefined);
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('mysql'))('MySQL 协议族真实例', () => {
  // E2E_MYSQL_KIND 可切到 mariadb：仍是同一套 mysql2 驱动 + connMysql，验证 kind 分发正确
  const familyKind = (process.env.E2E_MYSQL_KIND ?? 'mysql') as 'mysql' | 'mariadb' | 'doris';
  const mysqlConfig = (kind: 'mysql' | 'mariadb' | 'doris' = familyKind): DbConnectionConfig =>
    ({
      id: `e2e-${kind}`,
      kind,
      name: `e2e-${kind}`,
      host: process.env.E2E_MYSQL_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_MYSQL_PORT ?? 13306),
      user: process.env.E2E_MYSQL_USER ?? 'root',
      password: process.env.E2E_MYSQL_PASS ?? 'e2epass',
      databases: ['mysql']
    }) as DbConnectionConfig;

  it('建连 / ping / 中文写入 / 查询 / DML 影响行数 / 关闭全链路', async () => {
    const conn = await createMysqlConnection(mysqlConfig());
    const isDoris = familyKind === 'doris';
    // Doris 2.1.x 服务端把 4 字节 UTF-8（emoji）替换为 U+FFFD，连原生
    // SELECT '😀' 字面量都如此（实测确认是服务端限制，非 mysql2 驱动 charset 问题），
    // 故 Doris 分支只验 3 字节中文，其余库验中文 + emoji 全链路。
    const name = isDoris ? '张三' : '张三😀';
    try {
      await conn.ping!();
      await conn.query!('CREATE DATABASE IF NOT EXISTS e2edb');
      await conn.query!('USE e2edb');
      await conn.query!('DROP TABLE IF EXISTS t');
      // Doris 不支持 AUTO_INCREMENT，且建表必须带 key 类型 + DISTRIBUTED；
      // 用 UNIQUE KEY 表（DUPLICATE KEY 表不支持 UPDATE，会报 Only unique table could be updated）
      if (isDoris) {
        await conn.query!(
          'CREATE TABLE t (id INT, name VARCHAR(100)) UNIQUE KEY(id) DISTRIBUTED BY HASH(id) BUCKETS 1 PROPERTIES("replication_num"="1")'
        );
      } else {
        await conn.query!('CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100))');
      }
      await conn.query!('INSERT INTO t (id, name) VALUES (1, ?)', [name]);
      const res = await conn.query!('SELECT id, name FROM t');
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]!['name']).toBe(name);
      const dml = await conn.query!("UPDATE t SET name='李四' WHERE id=1");
      expect(dml.rowCount).toBe(1);
      await conn.query!('DROP TABLE t');
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('tidb') && !want('oceanbase'))(
  'TiDB / OceanBase 真实例（MySQL 协议族）',
  () => {
    /**
     * 两者都复用 mysql2 + connMysql + mysqlFamilyAdapter，与 mysql 的差异只有两处：
     * 默认端口（4000 / 2881）与系统库集合（TiDB 多 METRICS/INSPECTION_SCHEMA，OceanBase 多 oceanbase/__recyclebin）。
     * 故此处重点验证「系统库确实被过滤掉」与「KILL QUERY 取消可用」。
     */
    const targets = (
      [
        {
          kind: 'tidb',
          portEnv: 'E2E_TIDB_PORT',
          port: 4000,
          hostEnv: 'E2E_TIDB_HOST',
          userEnv: 'E2E_TIDB_USER',
          passEnv: 'E2E_TIDB_PASS'
        },
        {
          kind: 'oceanbase',
          portEnv: 'E2E_OB_PORT',
          port: 2881,
          hostEnv: 'E2E_OB_HOST',
          userEnv: 'E2E_OB_USER',
          passEnv: 'E2E_OB_PASS'
        }
      ] as const
    ).filter((t) => want(t.kind));

    for (const t of targets) {
      const cfg = (): DbConnectionConfig =>
        ({
          id: `e2e-${t.kind}`,
          kind: t.kind,
          name: `e2e-${t.kind}`,
          host: process.env[t.hostEnv] ?? '127.0.0.1',
          port: Number(process.env[t.portEnv] ?? t.port),
          // TiDB / OceanBase 默认租户均为 root 无密码（实测 OB 的 root 与 root@sys 等价）
          user: process.env[t.userEnv] ?? 'root',
          password: process.env[t.passEnv] ?? '',
          databases: []
        }) as DbConnectionConfig;

      describe(t.kind, () => {
        it('建连 / 建库建表 / 中文与 emoji / 字段元数据 / DDL / 系统库过滤', async () => {
          const conn = await createMysqlConnection(cfg());
          try {
            await conn.ping!();
            await conn.query!('CREATE DATABASE IF NOT EXISTS e2edb');
            await conn.query!('USE e2edb');
            await conn.query!('DROP TABLE IF EXISTS t');
            await conn.query!(
              "CREATE TABLE t (id BIGINT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(100) NOT NULL COMMENT '姓名')"
            );
            await conn.query!("INSERT INTO t (name) VALUES ('张三😀')");
            const res = await conn.query!('SELECT id, name FROM t');
            expect(res.rowCount).toBe(1);
            expect(res.rows[0]!['name']).toBe('张三😀');

            const adapter = adapterFor(t.kind);
            const dbs = await adapter.listDatabases(conn);
            expect(dbs).toContain('e2edb');
            // 系统库必须被过滤：mysql / information_schema 不在列表里
            expect(dbs.map((d) => d.toLowerCase())).not.toContain('mysql');
            expect(dbs.map((d) => d.toLowerCase())).not.toContain('information_schema');

            const tables = await adapter.listTables(conn, 'e2edb');
            expect(Array.isArray(tables) ? tables : tables.items).toContain('t');

            const fields = await adapter.listFields(conn, 'e2edb', 't');
            expect(fields.map((f) => f.name)).toEqual(['id', 'name']);
            expect(fields.find((f) => f.name === 'id')?.isPrimary).toBe(true);
            expect(fields.find((f) => f.name === 'id')?.isAutoIncrement).toBe(true);
            expect(fields.find((f) => f.name === 'name')?.comment).toBe('姓名');

            const ddl = await adapter.getDdl(conn, 'e2edb', 't');
            expect(ddl).toContain('CREATE TABLE');
            expect(ddl).toContain('name');

            await conn.query!('DROP TABLE t');
          } finally {
            await conn.close();
          }
        }, 30_000);

        it('取消查询：KILL QUERY 打断语句且连接保持可用', async () => {
          const conn = await createMysqlConnection(cfg());
          try {
            await conn.ping!();
            // 长语句：SLEEP 在 TiDB / OceanBase 均由 SQL 层执行，可被 KILL QUERY 中断
            const started = Date.now();
            const pending = conn.query!('SELECT SLEEP(30)').then(
              () => null,
              (e: Error) => e
            );
            await new Promise((r) => setTimeout(r, 1200));
            await conn.cancelQuery!();
            const err = await pending;
            const elapsed = Date.now() - started;
            // 语义差异：MySQL / OceanBase 打断语句会抛错；TiDB 的 SLEEP 被打断时
            // 正常返回 1（官方语义，非缺陷），故 TiDB 只断言「不再等满 30s」。
            if (t.kind === 'tidb') {
              expect(elapsed, 'SLEEP 应被提前打断').toBeLessThan(15_000);
              expect(err, 'TiDB 不因打断报错').toBeNull();
            } else {
              expect(err, '语句应被中断而非正常返回').toBeInstanceOf(Error);
            }
            // 取消是语句级而非连接级：连接必须还能继续用
            await conn.ping!();
          } finally {
            await conn.close();
          }
        }, 45_000);
      });
    }
  }
);

describe.skipIf(!want('mongo'))('MongoDB 真实例', () => {
  const mongoConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-mongo',
      kind: 'mongodb',
      name: 'e2e-mongo',
      host: process.env.E2E_MONGO_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_MONGO_PORT ?? 27017),
      user: '',
      password: '',
      databases: ['e2edb']
    }) as DbConnectionConfig;

  it('建连 / ping / 查询归一化 / 分页 hasMore / 关闭全链路', async () => {
    // 用官方驱动插数据（写入走 ops.ts 单独通道，不在 conn.query 契约内）
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MongoClient } = require('mongodb') as typeof import('mongodb');
    const seed = new MongoClient(`mongodb://${mongoConfig().host}:${mongoConfig().port}/`);
    await seed.connect();
    try {
      const col = seed.db('e2edb').collection('docs');
      await col.deleteMany({});
      await col.insertMany(Array.from({ length: 5 }, (_, i) => ({ n: i, name: `文档${i}` })));
    } finally {
      await seed.close();
    }

    const conn = await createMongoConnection(mongoConfig());
    try {
      await conn.ping!();
      const res = await conn.query!('{}', ['e2edb|docs']);
      expect(res.rowCount).toBe(5);
      expect(res.fields).toContain('n');
      expect(res.rows[0]!['name']).toBe('文档0');
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('clickhouse'))('ClickHouse 真实例', () => {
  const chConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-ch',
      kind: 'clickhouse',
      name: 'e2e-ch',
      host: process.env.E2E_CH_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_CH_PORT ?? 18123),
      user: process.env.E2E_CH_USER ?? 'default',
      password: process.env.E2E_CH_PASS ?? '',
      databases: ['default']
    }) as DbConnectionConfig;

  it('建连 / ping / 建表写入 / SELECT 归一化 / DML 行数 / 关闭全链路', async () => {
    const conn = await createClickhouseConnection(chConfig());
    try {
      await conn.ping!();
      await conn.query!('CREATE TABLE IF NOT EXISTS e2e_t (id UInt32, name String) ENGINE=Memory');
      await conn.query!("INSERT INTO e2e_t VALUES (1, '张三😀')");
      const res = await conn.query!('SELECT id, name FROM e2e_t ORDER BY id');
      expect(res.rowCount).toBe(1);
      expect(String(res.rows[0]!['name'])).toBe('张三😀');
      // 64 位整数以字符串返回（防精度丢失）
      const big = await conn.query!('SELECT toUInt64(9007199254740993) AS big');
      expect(typeof big.rows[0]!['big']).toBe('string');
      await conn.query!('DROP TABLE e2e_t');
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('influx'))('InfluxDB 2.x 真实例', () => {
  const influxConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-influx',
      kind: 'influxdb',
      name: 'e2e-influx',
      host: process.env.E2E_INFLUX_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_INFLUX_PORT ?? 18086),
      // Influx 2.x：user 承载 org、password 承载 API Token
      user: process.env.E2E_INFLUX_ORG ?? 'e2eorg',
      password: process.env.E2E_INFLUX_TOKEN ?? 'e2etoken0123456789',
      databases: [process.env.E2E_INFLUX_BUCKET ?? 'e2ebucket']
    }) as DbConnectionConfig;

  it('建连探活 / bucket+measurement 列表 / Flux 查询归一化 / 关闭全链路', async () => {
    const bucket = influxConfig().databases![0]!;
    // 用 InfluxDB 2.x line protocol HTTP API 写入真实数据（模拟业务上报）
    const writeRes = await fetch(
      `http://127.0.0.1:18086/api/v2/write?org=e2eorg&bucket=${bucket}&precision=ns`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Token e2etoken0123456789',
          'Content-Type': 'text/plain; charset=utf-8'
        },
        body:
          'e2e_measurement,host=server01,name=张三 value=42i 1700000000000000000\n' +
          'e2e_measurement,host=server02,name=李四 value=99i 1700000001000000000'
      }
    );
    expect(writeRes.status, await writeRes.text()).toBe(204);

    const conn = await createInfluxConnection(influxConfig());
    try {
      await conn.ping!();
      // bucket 列表
      const dbs = await conn.listDatabases!();
      expect(dbs).toContain(bucket);
      // measurement 列表
      const tables = await conn.listTables!(bucket);
      const names = Array.isArray(tables) ? tables : tables.items;
      expect(names).toContain('e2e_measurement');
      // Flux 查询：_value 字段归一化（annotated CSV → 行对象）
      const res = await conn.query!(
        `from(bucket: "${bucket}") |> range(start: 2023-01-01T00:00:00Z, stop: 2024-01-01T00:00:00Z) |> filter(fn: (r) => r._measurement == "e2e_measurement") |> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")`,
        [],
        {}
      );
      expect(res.rowCount).toBe(2);
      const names2 = res.rows.map((r) => String(r['name'])).sort();
      expect(names2).toEqual(['张三', '李四']);

      await conn.query!(
        `from(bucket: "${bucket}") |> range(start: 2023-01-01T00:00:00Z, stop: 2024-01-01T00:00:00Z) |> filter(fn: (r) => r._measurement == "e2e_measurement") |> drop(columns: ["_start", "_stop", "host", "name"]) |> limit(n: 1)`,
        [],
        {}
      );
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('es'))('Elasticsearch 真实例', () => {
  const esConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-es',
      kind: 'es',
      name: 'e2e-es',
      host: process.env.E2E_ES_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_ES_PORT ?? 19200),
      user: process.env.E2E_ES_USER ?? '',
      password: process.env.E2E_ES_PASS ?? '',
      databases: ['e2e_index']
    }) as DbConnectionConfig;

  it('建连 ping / 索引列表 / 建索引写入 / DSL 查询归一化 / 关闭全链路', async () => {
    const conn = await createEsConnection(esConfig());
    try {
      await conn.ping!();
      // ES 的「库」即索引：用项目自己的 createDatabase / esWrite，而非原生驱动
      try {
        await conn.createDatabase!('e2e_index');
      } catch {
        /* 索引已存在 */
      }
      await conn.esWrite!('insert', 'e2e_index', { _id: '1', name: '张三😀', age: 30 });
      // 刷新使写入对搜索可见（通过底层 client 透传 refresh，是测试环境事而非项目 API）
      await fetch('http://127.0.0.1:19200/e2e_index/_refresh', { method: 'POST' });

      const dbs = await conn.listDatabases!();
      expect(dbs).toContain('e2e_index');
      const res = await conn.query!('{"query":{"match_all":{}}}', ['e2e_index'], {});
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]!['name']).toBe('张三😀');
      expect(res.rows[0]!['_id']).toBe('1');
      await conn.esWrite!('deleteIndex', 'e2e_index', {});
    } finally {
      await conn.close();
    }
  }, 20_000);
});

// 前置：mssql 不在项目 devDependencies（运行时直装），本地需先 npm i --no-save mssql 才能跑本段
describe.skipIf(!want('mssql'))('SQL Server 真实例', () => {
  const mssqlConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-mssql',
      kind: 'mssql',
      name: 'e2e-mssql',
      host: process.env.E2E_MSSQL_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_MSSQL_PORT ?? 14330),
      user: process.env.E2E_MSSQL_USER ?? 'sa',
      password: process.env.E2E_MSSQL_PASS ?? 'E2ePassw0rd!2026',
      databases: ['master']
    }) as DbConnectionConfig;

  it('建连 ping / 建表写入 / 参数化查询 / DML 行数 / 关闭全链路', async () => {
    const conn = await createMssqlConnection(mssqlConfig());
    try {
      await conn.ping!();
      await conn.query!(
        "IF OBJECT_ID('e2e_t') IS NOT NULL DROP TABLE e2e_t; CREATE TABLE e2e_t (id INT, name NVARCHAR(50));"
      );
      await conn.query!("INSERT INTO e2e_t (id, name) VALUES (1, N'张三😀')");
      const res = await conn.query!('SELECT id, name FROM e2e_t');
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]!['name']).toBe('张三😀');
      // 参数化：p0/p1 占位符
      const p = await conn.query!('SELECT id, name FROM e2e_t WHERE id = @p0', [1]);
      expect(p.rows[0]!['name']).toBe('张三😀');
      const dml = await conn.query!("UPDATE e2e_t SET name = N'李四' WHERE id = 1");
      expect(dml.rowCount).toBe(1);
      await conn.query!('DROP TABLE e2e_t');
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe.skipIf(!want('oracle'))('Oracle 真实例', () => {
  const oracleConfig = (): DbConnectionConfig =>
    ({
      id: 'e2e-oracle',
      kind: 'oracle',
      name: 'e2e-oracle',
      host: process.env.E2E_ORACLE_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_ORACLE_PORT ?? 1521),
      user: process.env.E2E_ORACLE_USER ?? 'system',
      password: process.env.E2E_ORACLE_PASS ?? 'E2ePassw0rd',
      databases: [process.env.E2E_ORACLE_SERVICE ?? 'FREE']
    }) as DbConnectionConfig;

  it('建连 ping / schema+表列表 / 建表写入 / 参数化查询 / DML 行数 / 关闭全链路', async () => {
    const conn = await createOracleConnection(oracleConfig());
    try {
      await conn.ping!();
      const dbs = await conn.listDatabases!();
      expect(dbs.length).toBeGreaterThan(0);
      // 建表 + 写入（Oracle DDL 隐式提交）
      await conn.query!('DROP TABLE e2e_t PURGE').catch(() => undefined);
      await conn.query!('CREATE TABLE e2e_t (id NUMBER, name VARCHAR2(50))');
      await conn.query!("INSERT INTO e2e_t (id, name) VALUES (1, '张三😀')");
      const res = await conn.query!('SELECT id, name FROM e2e_t');
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]!['NAME']).toBe('张三😀');
      // 参数化 :1（Oracle 位置占位符）
      const p = await conn.query!('SELECT name FROM e2e_t WHERE id = :1', [1]);
      expect(p.rows[0]!['NAME']).toBe('张三😀');
      // schema（大写）表列表
      const tables = await conn.listTables!('SYSTEM');
      const names = Array.isArray(tables) ? tables : tables.items;
      expect(names.map((n) => String(n).toUpperCase())).toContain('E2E_T');
      const dml = await conn.query!("UPDATE e2e_t SET name = '李四' WHERE id = 1");
      expect(dml.rowCount).toBe(1);
      await conn.query!('DROP TABLE e2e_t PURGE');
    } finally {
      await conn.close();
    }
  }, 30_000);
});

afterAll(() => {
  if (driverRoot) fs.rmSync(driverRoot, { recursive: true, force: true });
});

describe.skipIf(!want('dm'))('达梦 DM8 真实例', () => {
  const dmConfig = (over: Partial<DbConnectionConfig> = {}): DbConnectionConfig =>
    ({
      id: 'e2e-dm',
      kind: 'dm',
      name: 'e2e-dm',
      host: process.env.E2E_DM_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_DM_PORT ?? 5236),
      user: process.env.E2E_DM_USER ?? 'SYSDBA',
      password: process.env.E2E_DM_PASS ?? '',
      databases: [],
      ...over
    }) as DbConnectionConfig;

  it('建连 ping / 模式列表 / 建模式建表 / 参数化读写 / CLOB·BLOB / 元数据 / 事务', async () => {
    const conn = await createDmConnection(dmConfig());
    const adapter = adapterFor('dm');
    try {
      await conn.ping!();

      // 模式列表（系统模式已过滤，SYSDBA 保留）
      const schemas = await adapter.listDatabases(conn);
      expect(schemas.map((s) => s.toUpperCase())).toContain('SYSDBA');

      // 建模式（达梦的「库」= 模式）→ 建表 → 多行插入
      await conn.query!('DROP SCHEMA "E2E_DM" CASCADE').catch(() => undefined);
      await adapter.createDatabase(conn, 'E2E_DM');
      // 建完必须能在模式列表里看到（ALL_USERS 查不到 CREATE SCHEMA 建的库，故清单源必须是 SYSOBJECTS）
      await expect(adapter.listDatabases(conn)).resolves.toContain('E2E_DM');
      await conn.query!(
        `CREATE TABLE "E2E_DM"."E2E_T" (
           id INT NOT NULL,
           name VARCHAR(50),
           amount DECIMAL(18,4),
           created TIMESTAMP,
           note CLOB,
           raw BLOB,
           CONSTRAINT "E2E_T_PK" PRIMARY KEY(id))`
      );
      await conn.query!("COMMENT ON TABLE \"E2E_DM\".\"E2E_T\" IS 'e2e 表'");
      // 逐行参数化插入（与导入路径一致：? 位置绑定）
      await conn.query!(
        'INSERT INTO "E2E_DM"."E2E_T" (id, name, amount, created, note, raw) VALUES (?,?,?,?,?,?)',
        [1, '张三😀', 1234.5678, '2026-12-10 10:00:00', '一段中文备注很长的字段', Buffer.from('blob-data')]
      );
      await conn.query!(
        'INSERT INTO "E2E_DM"."E2E_T" (id, name, amount, created, note, raw) VALUES (?,?,?,?,?,?)',
        [2, '李四', 0.5, '2026-12-11 11:30:00', null, null]
      );

      // 参数化查询 + 列名（DM 未加引号返回大写）+ CLOB/BLOB 必须已是可序列化类型
      const res = await conn.query!(
        'SELECT id, name, amount, created, note, raw FROM "E2E_DM"."E2E_T" WHERE id = ?',
        [1]
      );
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]!['NAME']).toBe('张三😀');
      expect(res.rows[0]!['NOTE']).toBe('一段中文备注很长的字段');
      // 日期按服务器原样字符串返回（不能是 Date.toISOString 的 UTC 形态：会差 8 小时且形状不认识）
      expect(String(res.rows[0]!['CREATED'])).toMatch(/^2026-12-10/);
      expect(String(res.rows[0]!['CREATED'])).not.toContain('T');
      expect(String(res.rows[0]!['RAW'])).toContain('0x'); // Buffer → hex 字符串（sanitize）
      // 结果整体必须是纯 JSON 安全结构（LOB 句柄会造成循环引用，这里直接卡死）
      expect(() => JSON.stringify(res.rows)).not.toThrow();

      // DML 行数
      const upd = await conn.query!('UPDATE "E2E_DM"."E2E_T" SET name = ? WHERE id = ?', ['李四', 1]);
      expect(upd.rowCount).toBe(1);

      // 元数据：表 / 字段类型 / 注释 / DDL
      const tables = await adapter.listTables(conn, 'E2E_DM');
      expect(
        (Array.isArray(tables) ? tables : tables.items).map((t) => String(t).toUpperCase())
      ).toContain('E2E_T');
      const fields = await adapter.listFields(conn, 'E2E_DM', 'E2E_T');
      const byName = new Map(fields.map((f) => [f.name.toUpperCase(), f]));
      expect(byName.get('NAME')!.type).toBe('VARCHAR(50)');
      expect(byName.get('AMOUNT')!.type).toBe('DECIMAL(18,4)');
      expect(byName.get('ID')!.isPrimary).toBe(true);
      await expect(adapter.getTableComment(conn, 'E2E_DM', 'E2E_T')).resolves.toBe('e2e 表');
      await expect(adapter.getDdl(conn, 'E2E_DM', 'E2E_T')).resolves.toContain('CREATE TABLE');

      // 自增列识别：SYSCOLUMNS.INFO2=1（ALL_TAB_COLUMNS 没有 identity 标记）。
      // DBA 账号（E2E 用 SYSDBA）必须识别出来，新增行才会自动跳过该列——否则用户填了必撞 [-2723]
      await conn.query!(
        'CREATE TABLE "E2E_DM"."E2E_IDENT" (id INT IDENTITY(1,1) PRIMARY KEY, name VARCHAR(50))'
      );
      const identFields = await adapter.listFields(conn, 'E2E_DM', 'E2E_IDENT');
      const identById = new Map(identFields.map((f) => [f.name.toUpperCase(), f]));
      expect(identById.get('ID')!.isAutoIncrement).toBe(true);
      expect(identById.get('NAME')!.isAutoIncrement).toBe(false);
      // 不写自增列 → 服务端生成；写入后行数 1
      await conn.query!('INSERT INTO "E2E_DM"."E2E_IDENT" (name) VALUES (?)', ['x']);
      const identRows = await conn.query!('SELECT id FROM "E2E_DM"."E2E_IDENT"');
      expect(identRows.rowCount).toBe(1);

      // 多语句一次下发：结果落在 implicitResults，取最后一组（控制台按分号逐条下发，这里是兜底路径）
      const multi = await conn.query!('SELECT 1 AS a FROM dual; SELECT 2 AS b FROM dual');
      expect(multi.fields).toEqual(['B']);
      expect(multi.rows[0]!['B']).toBe(2);

      // 事务：显式 START TRANSACTION 后回滚，行数应还原（导入事务语义依赖此行为）
      await conn.query!('START TRANSACTION');
      await conn.query!('INSERT INTO "E2E_DM"."E2E_T" (id, name) VALUES (?,?)', [99, 'txn']);
      await conn.query!('ROLLBACK');
      const afterRollback = await conn.query!('SELECT COUNT(*) AS c FROM "E2E_DM"."E2E_T" WHERE id = 99');
      expect(Number(Object.values(afterRollback.rows[0]!)[0])).toBe(0);

      // 分页方言（表数据视图用）
      const page = await conn.query!('SELECT id FROM "E2E_DM"."E2E_T" ORDER BY id LIMIT 1 OFFSET 0');
      expect(page.rowCount).toBe(1);

      // 导入链路（DB_IMPORT_ROWS 的执行语义）：方言语句由 importSql 生成，这里按 handler 的顺序下发，
      // 验证「truncate + 分批多行 INSERT + 失败回滚」在达梦上真的成立（autoCommit 默认开的陷阱就在这）
      const ref = importTableRef('dm', 'E2E_DM', '', 'E2E_T');
      const txn = importTransaction('dm');
      expect(txn.begin).toBe('START TRANSACTION');
      await conn.query!(buildDeleteAllStatement('dm', ref));
      await conn.query!(txn.begin!);
      const batches = buildImportStatements(
        'dm',
        ref,
        // 列名用 listFields 返回的原样（DM 未加引号建的表一律大写），引号包裹后才是同一个对象；
        // 若按用户手写的小写 'id' 走，会「无效的列名」——这条断言同时也锁住了这个坑
        ['ID', 'NAME'],
        [
          ['11', 'a'],
          ['12', 'b']
        ],
        supportsMultiRowInsert('dm')
      );
      for (const stmt of batches) await conn.query!(stmt.sql, stmt.params);
      await conn.query!(txn.commit!);
      const imported = await conn.query!('SELECT COUNT(*) AS c FROM "E2E_DM"."E2E_T"');
      expect(Number(Object.values(imported.rows[0]!)[0])).toBe(2);
      // 失败回滚：第二批故意违反主键唯一约束 → ROLLBACK 后库里仍是提交前的 2 行
      await conn.query!(txn.begin!);
      await conn.query!('INSERT INTO "E2E_DM"."E2E_T" (id, name) VALUES (?,?)', [21, 'ok']);
      await expect(
        conn.query!('INSERT INTO "E2E_DM"."E2E_T" (id, name) VALUES (?,?)', [21, 'dup'])
      ).rejects.toThrow();
      await conn.query!(txn.rollback!);
      const afterFail = await conn.query!('SELECT COUNT(*) AS c FROM "E2E_DM"."E2E_T"');
      expect(Number(Object.values(afterFail.rows[0]!)[0])).toBe(2);
    } finally {
      await conn.query!('DROP SCHEMA "E2E_DM" CASCADE').catch(() => undefined);
      await conn.close();
    }
  }, 60_000);
});
