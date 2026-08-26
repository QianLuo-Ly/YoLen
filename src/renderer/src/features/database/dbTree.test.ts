import { describe, expect, it } from 'vitest';
import type { DbKind } from '@shared/types';
import { decodeIdPart } from '../types';
import { dbNodeId, parseTableEntries, schemaNodeId, tableNodeId } from './dbTree';

describe('树节点 id 组成（dbNodeId / schemaNodeId / tableNodeId）', () => {
  it('round-trip：名称含 | % 中文时各段可还原且不歧义', () => {
    for (const db of ['orders', 'db|1', '50%', '中文库']) {
      expect(decodeIdPart(dbNodeId('c1', db).split('|')[2])).toBe(db);
    }
    const sId = schemaNodeId('c1', 'db|1', 's c');
    expect(decodeIdPart(sId.split('|')[2])).toBe('db|1');
    expect(decodeIdPart(sId.split('|')[3])).toBe('s c');
    const tId = tableNodeId('c1', 'db|1', '', 't|x');
    const parts = tId.split('|');
    expect(decodeIdPart(parts[2])).toBe('db|1');
    expect(decodeIdPart(parts[3])).toBe('');
    expect(decodeIdPart(parts[4])).toBe('t|x');
  });
});

describe('parseTableEntries（表列表条目按类型解析）', () => {
  it('无 schema 概念的类型（MySQL 协议族 / Oracle / ClickHouse / MongoDB / Redis / SQLite）：纯表名', () => {
    const kinds: DbKind[] = [
      'mysql',
      'mariadb',
      'doris',
      'oracle',
      'clickhouse',
      'mongodb',
      'redis',
      'sqlite'
    ];
    for (const kind of kinds) {
      expect(parseTableEntries(kind, ['a', 'b'])).toEqual([
        { schema: '', table: 'a' },
        { schema: '', table: 'b' }
      ]);
    }
  });
  it('PostgreSQL / SQL Server："schema|table" 拆分，旧缓存纯表名回退默认 schema', () => {
    expect(parseTableEntries('postgres', ['public|users', 's|orders'])).toEqual([
      { schema: 'public', table: 'users' },
      { schema: 's', table: 'orders' }
    ]);
    expect(parseTableEntries('postgres', ['users'])).toEqual([
      { schema: 'public', table: 'users' }
    ]);
    expect(parseTableEntries('mssql', ['users'])).toEqual([{ schema: 'dbo', table: 'users' }]);
  });
});
