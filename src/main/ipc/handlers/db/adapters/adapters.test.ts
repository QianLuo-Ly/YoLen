import { describe, expect, it } from 'vitest';
import type { DbKind, DbQueryOptions } from '@shared/types';
import type { ActiveConnection } from '../util';
import { adapterFor } from './index';

/**
 * adapter 行为测试：用假连接（仅 mock query / 驱动级方法）验证各协议族适配器的
 * 元数据查询逻辑（系统库过滤 / 绑定库校验 / 主键序号注入 / 截断透传），无需真实数据库。
 * 适配器层不依赖 electron（mysqlFamily 已改用 shared 单一事实源），vitest node 环境可直接加载。
 */

type QueryResult = {
  fields: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  hasMore?: boolean;
};

/** 假连接：query 按调用顺序返回预设结果（超出后复用最后一个） */
function fakeConn(kind: DbKind, results: QueryResult[]): ActiveConnection {
  let i = 0;
  return {
    kind,
    close: async () => {},
    ping: async () => {},
    query: async () => results[Math.min(i++, results.length - 1)]
  } as unknown as ActiveConnection;
}

describe('mysqlFamilyAdapter（mysql / mariadb / doris）', () => {
  it('listDatabases 过滤系统库（information_schema/mysql/performance_schema/sys）', async () => {
    const conn = fakeConn('mysql', [
      {
        fields: ['Database'],
        rows: [
          { Database: 'information_schema' },
          { Database: 'mysql' },
          { Database: 'performance_schema' },
          { Database: 'sys' },
          { Database: 'app' }
        ],
        rowCount: 5
      }
    ]);
    await expect(adapterFor('mysql').listDatabases(conn)).resolves.toEqual(['app']);
  });

  it('listDatabases（Doris）额外过滤内部元数据库 __internal_schema', async () => {
    const conn = fakeConn('doris', [
      {
        fields: ['Database'],
        rows: [
          { Database: 'information_schema' },
          { Database: 'mysql' },
          { Database: '__internal_schema' },
          { Database: 'dwd' }
        ],
        rowCount: 4
      }
    ]);
    await expect(adapterFor('doris').listDatabases(conn)).resolves.toEqual(['dwd']);
  });

  it('listTables 取每行首列值（SHOW TABLES 形状）', async () => {
    const conn = fakeConn('mysql', [
      {
        fields: ['Tables_in_app'],
        rows: [{ Tables_in_app: 'users' }, { Tables_in_app: 'orders' }],
        rowCount: 2
      }
    ]);
    await expect(adapterFor('mysql').listTables(conn, 'app')).resolves.toEqual(['users', 'orders']);
  });

  it('listTables：超过上限时透传 truncated 标记（与 Redis 键列表同一契约）', async () => {
    const conn = fakeConn('mysql', [
      {
        fields: ['Tables_in_app'],
        rows: [{ Tables_in_app: 't1' }, { Tables_in_app: 't2' }],
        rowCount: 1001,
        hasMore: true
      }
    ]);
    await expect(adapterFor('mysql').listTables(conn, 'app')).resolves.toEqual({
      items: ['t1', 't2'],
      truncated: true
    });
  });

  it('listFields：SHOW FULL COLUMNS + SHOW INDEX 联合主键序号 + 自增标记', async () => {
    const conn = fakeConn('mysql', [
      {
        fields: ['Field', 'Type', 'Key', 'Extra'],
        rows: [
          { Field: 'id', Type: 'int', Key: 'PRI', Extra: 'auto_increment' },
          { Field: 'org_id', Type: 'int', Key: 'PRI', Extra: '' },
          { Field: 'name', Type: 'varchar(50)', Key: '', Extra: '' }
        ],
        rowCount: 3
      },
      {
        fields: ['Column_name', 'Seq_in_index'],
        rows: [
          { Column_name: 'org_id', Seq_in_index: 1 },
          { Column_name: 'id', Seq_in_index: 2 }
        ],
        rowCount: 2
      }
    ]);
    const fields = await adapterFor('mysql').listFields(conn, 'app', 'users');
    expect(fields).toHaveLength(3);
    expect(fields[0]).toMatchObject({
      name: 'id',
      type: 'int',
      isPrimary: true,
      primaryOrder: 2,
      isAutoIncrement: true
    });
    expect(fields[1]).toMatchObject({ name: 'org_id', isPrimary: true, primaryOrder: 1 });
    expect(fields[2]).toMatchObject({ name: 'name', isPrimary: false, isAutoIncrement: false });
  });
});

describe('postgresAdapter', () => {
  it('listTables：返回 "schema|table" 复合名（含视图）', async () => {
    const conn = fakeConn('postgres', [
      {
        fields: ['schemaname', 'tablename'],
        rows: [
          { schemaname: 'public', tablename: 'users' },
          { schemaname: 'public', tablename: 'v_users' },
          { schemaname: 'sales', tablename: 'orders' }
        ],
        rowCount: 3
      }
    ]);
    await expect(adapterFor('postgres').listTables(conn, 'app')).resolves.toEqual([
      'public|users',
      'public|v_users',
      'sales|orders'
    ]);
  });

  it('listTables：目标库随查询下传（跨库由连接层路由到该库的辅助连接）', async () => {
    const calls: { sql: string; options?: DbQueryOptions }[] = [];
    const conn = {
      kind: 'postgres',
      close: async () => {},
      query: async (sql: string, _params?: unknown[], options?: DbQueryOptions) => {
        calls.push({ sql, options });
        return { fields: ['schemaname', 'tablename'], rows: [], rowCount: 0 };
      }
    } as unknown as ActiveConnection;
    await adapterFor('postgres').listTables(conn, 'other_db');
    await adapterFor('postgres').listSchemas(conn, 'other_db');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.options).toEqual({ database: 'other_db' });
    }
  });

  it('listTables：超过上限时透传 truncated 标记', async () => {
    const conn = fakeConn('postgres', [
      {
        fields: ['schemaname', 'tablename'],
        rows: [{ schemaname: 'public', tablename: 'users' }],
        rowCount: 1001,
        hasMore: true
      }
    ]);
    await expect(adapterFor('postgres').listTables(conn, 'app')).resolves.toEqual({
      items: ['public|users'],
      truncated: true
    });
  });

  it('listSchemas：返回 schema 名', async () => {
    const conn = fakeConn('postgres', [
      {
        fields: ['name'],
        rows: [{ name: 'public' }, { name: 'sales' }],
        rowCount: 2
      }
    ]);
    await expect(adapterFor('postgres').listSchemas(conn, 'app')).resolves.toEqual([
      'public',
      'sales'
    ]);
  });
});

describe('BASE_ADAPTER 委托与非关系型适配器', () => {
  it('adapterFor(redis).listTables 透传驱动级截断标记', async () => {
    const conn = fakeConn('redis', []);
    (conn as { listTables?: unknown }).listTables = async () => ({
      items: ['key1', 'key2'],
      truncated: true
    });
    await expect(adapterFor('redis').listTables(conn, '0')).resolves.toEqual({
      items: ['key1', 'key2'],
      truncated: true
    });
  });

  it('adapterFor(mongodb).listFields 返回空数组（无字段元数据概念）', async () => {
    const conn = fakeConn('mongodb', []);
    (conn as { listTables?: unknown }).listTables = async () => ['users'];
    await expect(adapterFor('mongodb').listFields(conn, 'app', 'users')).resolves.toEqual([]);
  });

  it('adapterFor(es).listTables 返回空数组（索引即 db 层，无二级对象）', async () => {
    const conn = fakeConn('es', []);
    await expect(adapterFor('es').listTables(conn, 'orders')).resolves.toEqual([]);
  });

  it('adapterFor(oracle).createDatabase 抛友好错误（schema 即用户）', async () => {
    const conn = fakeConn('oracle', []);
    await expect(adapterFor('oracle').createDatabase(conn, 'app')).rejects.toThrow(
      'Oracle 的 schema 即数据库用户'
    );
  });

  it('adapterFor(redis).createDatabase 抛友好错误（内置 db 编号）', async () => {
    const conn = fakeConn('redis', []);
    await expect(adapterFor('redis').createDatabase(conn, 'app')).rejects.toThrow(
      'Redis 使用内置 db 编号'
    );
  });

  it('adapterFor(mongodb).createDatabase 委托驱动级建库', async () => {
    const conn = fakeConn('mongodb', []);
    let called = false;
    (conn as { createDatabase?: unknown }).createDatabase = async () => {
      called = true;
    };
    await adapterFor('mongodb').createDatabase(conn, 'app');
    expect(called).toBe(true);
  });
});
