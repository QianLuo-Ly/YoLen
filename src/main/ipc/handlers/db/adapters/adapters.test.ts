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

describe('dmAdapter（达梦：模式即库层节点）', () => {
  it('listDatabases 首选 SYSOBJECTS：过滤系统模式、保留 SYSDBA 与自建模式', async () => {
    const conn = fakeConn('dm', [
      {
        fields: ['NAME'],
        rows: [
          { NAME: 'SYS' },
          { NAME: 'SYSAUDITOR' },
          { NAME: 'SYSSSO' },
          { NAME: 'CTISYS' },
          { NAME: 'DMHR' },
          { NAME: 'SYSDBA' },
          { NAME: 'YOLEN_PROBE' }
        ],
        rowCount: 7
      }
    ]);
    await expect(adapterFor('dm').listDatabases(conn)).resolves.toEqual([
      'DMHR',
      'SYSDBA',
      'YOLEN_PROBE'
    ]);
  });

  // 普通账号读 SYSOBJECTS 会 [-5504]：此时必须回退到 ALL_OBJECTS ∪ ALL_USERS，
  // 否则「连上了但树加载失败」（此前就是这条把普通账号直接打死）
  it('listDatabases 在 SYSOBJECTS 无权限时回退 ALL_OBJECTS ∪ ALL_USERS', async () => {
    let call = 0;
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async () => {
        call += 1;
        if (call === 1) throw new Error('[-5504] 没有[SYS.SYSOBJECTS]对象的查询权限');
        return {
          fields: ['NAME'],
          rows: [{ NAME: 'SYS' }, { NAME: 'SYSDBA' }, { NAME: 'APP' }],
          rowCount: 3
        };
      }
    } as unknown as ActiveConnection;
    await expect(adapterFor('dm').listDatabases(conn)).resolves.toEqual(['SYSDBA', 'APP']);
    expect(call).toBe(2);
  });

  it('listTables 合并表与视图（UNION ALL 两个占位符各绑一次 owner）', async () => {
    const conn = fakeConn('dm', [
      {
        fields: ['NAME'],
        rows: [{ NAME: 'T1' }, { NAME: 'V_ORDER' }],
        rowCount: 2
      }
    ]);
    await expect(adapterFor('dm').listTables(conn, 'SYSDBA')).resolves.toEqual(['T1', 'V_ORDER']);
  });

  it('listTables 未指定模式时回退登录用户（否则 owner=\'\' 静默返回空表）', async () => {
    const owners: unknown[][] = [];
    const conn = {
      kind: 'dm',
      user: 'SYSDBA',
      close: async () => {},
      ping: async () => {},
      query: async (_sql: string, params?: unknown[]) => {
        owners.push(params ?? []);
        return { fields: ['NAME'], rows: [{ NAME: 'T1' }], rowCount: 1 };
      }
    } as unknown as ActiveConnection;
    await expect(adapterFor('dm').listTables(conn, '')).resolves.toEqual(['T1']);
    expect(owners[0]).toEqual(['SYSDBA', 'SYSDBA']);
  });

  it('listFields 归一类型串（VARCHAR 补长度、DECIMAL 补精度标度）并标注主键序号', async () => {
    const conn = fakeConn('dm', [
      {
        fields: [],
        rows: [
          {
            name: 'ID',
            base_type: 'INT',
            len: 4,
            prec: null,
            scale: 0,
            nullable: 'N',
            col_default: null,
            col_comment: '',
            is_primary: 1,
            primary_order: 1
          },
          {
            name: 'NAME',
            base_type: 'VARCHAR',
            len: 50,
            prec: null,
            scale: 0,
            nullable: 'Y',
            col_default: null,
            col_comment: '姓名',
            is_primary: 0,
            primary_order: null
          },
          {
            name: 'AMOUNT',
            base_type: 'DECIMAL',
            len: 22,
            prec: 18,
            scale: 4,
            nullable: 'Y',
            col_default: null,
            col_comment: '',
            is_primary: 0,
            primary_order: null
          }
        ],
        rowCount: 3
      },
      // 第二次查询 = SYSCOLUMNS 自增识别（INFO2=1 的列）
      { fields: ['COL_NAME'], rows: [{ COL_NAME: 'ID' }], rowCount: 1 }
    ]);
    const fields = await adapterFor('dm').listFields(conn, 'SYSDBA', 'T1');
    expect(fields[0]).toMatchObject({
      name: 'ID',
      type: 'INT',
      isPrimary: true,
      primaryOrder: 1,
      isAutoIncrement: true
    });
    expect(fields[1]).toMatchObject({
      name: 'NAME',
      type: 'VARCHAR(50)',
      comment: '姓名',
      isAutoIncrement: false
    });
    expect(fields[2].type).toBe('DECIMAL(18,4)');
    expect(fields[2].isPrimary).toBe(false);
  });

  it('listFields 在 SYSCOLUMNS 无权限时静默降级（不识别自增列，其余元数据照常）', async () => {
    let call = 0;
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async () => {
        call += 1;
        if (call === 2) throw new Error('[-5504] 没有[SYS.SYSCOLUMNS]对象的查询权限');
        return {
          fields: [],
          rows: [
            {
              name: 'ID',
              base_type: 'INT',
              len: 4,
              prec: null,
              scale: 0,
              nullable: 'N',
              col_default: null,
              col_comment: '',
              is_primary: 1,
              primary_order: 1
            }
          ],
          rowCount: 1
        };
      }
    } as unknown as ActiveConnection;
    const fields = await adapterFor('dm').listFields(conn, 'SYSDBA', 'T1');
    expect(fields[0]).toMatchObject({ name: 'ID', isPrimary: true, isAutoIncrement: false });
  });

  it('getTableComment 读 ALL_TAB_COMMENTS（按位取第一个字段，DM 会把别名转大写）', async () => {
    const conn = fakeConn('dm', [
      { fields: ['COMMENTS'], rows: [{ COMMENTS: '探针表' }], rowCount: 1 }
    ]);
    await expect(adapterFor('dm').getTableComment(conn, 'SYSDBA', 'T1')).resolves.toBe('探针表');
  });

  it('createDatabase 生成 CREATE SCHEMA（达梦的「库」是模式）', async () => {
    const calls: string[] = [];
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async (sql: string) => {
        calls.push(sql);
        return { fields: [], rows: [], rowCount: 0 };
      }
    } as unknown as ActiveConnection;
    await adapterFor('dm').createDatabase(conn, 'my_schema');
    expect(calls[0]).toBe('CREATE SCHEMA "my_schema"');
  });

  // 单模式超过 QUERY_ROW_LIMIT 时侧栏不能静默截断（与 mysqlFamily / postgres 同一约定）
  it('listTables 透传 truncated（超过行上限时）', async () => {
    const conn = fakeConn('dm', [
      { fields: ['NAME'], rows: [{ NAME: 'T1' }], rowCount: 1, hasMore: true }
    ]);
    await expect(adapterFor('dm').listTables(conn, 'SYSDBA')).resolves.toEqual({
      items: ['T1'],
      truncated: true
    });
  });

  it('getDdl 在 DBMS_METADATA 不可用时回退到拼装版（含主键内联）', async () => {
    const seen: string[] = [];
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async (sql: string) => {
        seen.push(sql);
        if (sql.includes('all_views')) return { fields: ['N'], rows: [{ N: 0 }], rowCount: 1 };
        if (sql.includes('DBMS_METADATA')) throw new Error('[-5504] 无效的包名');
        return {
          fields: [],
          rows: [
            {
              name: 'ID',
              base_type: 'INT',
              len: 4,
              prec: null,
              scale: 0,
              nullable: 'N',
              col_default: null,
              col_comment: '',
              is_primary: 1,
              primary_order: 1
            }
          ],
          rowCount: 1
        };
      }
    } as unknown as ActiveConnection;
    const ddl = await adapterFor('dm').getDdl(conn, 'SYSDBA', 'T1');
    expect(ddl).toContain('CREATE TABLE "SYSDBA"."T1"');
    expect(ddl).toContain('"ID" INT PRIMARY KEY NOT NULL');
    // 判型之后按 TABLE 取 DDL，不是一律 'TABLE'
    expect(seen[1]).toContain('DBMS_METADATA.GET_DDL(?, ?, ?)');
  });

  it('getDdl 对视图用 VIEW 取 DDL，并补上结尾分号', async () => {
    const params: unknown[][] = [];
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async (sql: string, p?: unknown[]) => {
        if (sql.includes('all_views') && sql.includes('COUNT')) {
          return { fields: ['N'], rows: [{ N: 1 }], rowCount: 1 };
        }
        params.push(p ?? []);
        return {
          fields: ['DDL'],
          // 实测 DBMS_METADATA 输出不以分号结尾
          rows: [{ DDL: 'CREATE VIEW "SYSDBA"."V_ORDER" AS SELECT 1 X FROM dual' }],
          rowCount: 1
        };
      }
    } as unknown as ActiveConnection;
    const ddl = await adapterFor('dm').getDdl(conn, 'SYSDBA', 'V_ORDER');
    expect(params[0][0]).toBe('VIEW');
    expect(ddl.endsWith(';')).toBe(true);
  });

  it('getDdl 视图取不到服务端 DDL 时用 all_views.text 拼 CREATE VIEW', async () => {
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async (sql: string) => {
        if (sql.includes('COUNT')) return { fields: ['N'], rows: [{ N: 1 }], rowCount: 1 };
        if (sql.includes('DBMS_METADATA')) throw new Error('[-2007] 语法分析出错');
        return {
          fields: ['VIEW_TEXT'],
          rows: [{ VIEW_TEXT: 'SELECT id FROM t' }],
          rowCount: 1
        };
      }
    } as unknown as ActiveConnection;
    const ddl = await adapterFor('dm').getDdl(conn, 'SYSDBA', 'V_ORDER');
    expect(ddl).toBe('CREATE VIEW "SYSDBA"."V_ORDER" AS\nSELECT id FROM t;');
  });

  it('getDdl 表不存在（列元数据为空）时抛错，而不是拼出空的 CREATE TABLE', async () => {
    const conn = {
      kind: 'dm',
      close: async () => {},
      ping: async () => {},
      query: async (sql: string) => {
        if (sql.includes('COUNT')) return { fields: ['N'], rows: [{ N: 0 }], rowCount: 1 };
        if (sql.includes('DBMS_METADATA')) throw new Error('[-2106] 无效的表或视图名');
        return { fields: [], rows: [], rowCount: 0 };
      }
    } as unknown as ActiveConnection;
    await expect(adapterFor('dm').getDdl(conn, 'SYSDBA', 'NOPE')).rejects.toThrow(
      '未获取到建表语句'
    );
  });
});
