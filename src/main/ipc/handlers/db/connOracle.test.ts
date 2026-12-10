/**
 * connOracle 绑定参数契约回归（不依赖真 Oracle 实例）。
 *
 * 背景：oracledb 6.x 对 execute 的 binds 参数有两条硬约束，真实例 e2e 才暴露：
 *  1) 无参查询传 undefined 会 NJS-005（invalid value for parameter 2）→ 必须显式 [];
 *  2) 位置绑定按「占位符出现次数」计数，不按编号去重 → UNION ALL 两段各写 :1
 *     但只给 1 个值会 NJS-098 → 必须 :1/:2 且给两个值。
 * 这里用假驱动捕获 execute 调用，锁住这两条契约，避免以后重构又踩回去。
 */
import { describe, expect, it, vi } from 'vitest';
import type { DbConnectionConfig } from '@shared/types';

type ExecuteCall = { sql: string; binds: unknown[] | undefined };
const executeCalls: ExecuteCall[] = [];

const fakeConn = {
  execute: async (sql: string, binds?: unknown[]) => {
    executeCalls.push({ sql, binds });
    if (sql.includes('all_users')) return { rows: [{ USERNAME: 'APPUSER' }] };
    if (sql.includes('all_tables')) return { rows: [{ NAME: 'T1' }, { NAME: 'V1' }] };
    return { rows: [], rowsAffected: 0 };
  },
  break: async () => undefined,
  close: async () => undefined
};

vi.mock('./util', () => ({
  loadDriver: () => ({
    getConnection: async () => fakeConn,
    OUT_FORMAT_OBJECT: 4001,
    CLOB: 2003
  }),
  resolvePassword: (p: string) => p
}));

import { createOracleConnection } from './connOracle';

const config = {
  id: 't',
  kind: 'oracle',
  name: 't',
  host: '127.0.0.1',
  port: 1521,
  user: 'system',
  password: 'pw',
  databases: ['XE']
} as DbConnectionConfig;

describe('connOracle 绑定参数契约', () => {
  it('listDatabases 无参查询显式传空数组 binds（不得 undefined → NJS-005）', async () => {
    executeCalls.length = 0;
    const conn = await createOracleConnection(config);
    const dbs = await conn.listDatabases!();
    expect(dbs).toEqual(['APPUSER']);
    const call = executeCalls.find((c) => c.sql.includes('all_users'))!;
    expect(Array.isArray(call.binds)).toBe(true);
    expect(call.binds).toEqual([]);
    await conn.close();
  });

  it('listTables 的 UNION ALL 两处占位符各给一个值（不得重复 :1 → NJS-098）', async () => {
    executeCalls.length = 0;
    const conn = await createOracleConnection(config);
    const tables = await conn.listTables!('appuser');
    const names = Array.isArray(tables) ? tables : tables.items;
    expect(names).toEqual(['T1', 'V1']);
    const call = executeCalls.find((c) => c.sql.includes('all_tables'))!;
    // 两个不同的位置占位符
    expect(call.sql).toContain('owner = :1');
    expect(call.sql).toContain('owner = :2');
    // 且 binds 有两个值（都大写 owner）
    expect(call.binds).toEqual(['APPUSER', 'APPUSER']);
    await conn.close();
  });
});
