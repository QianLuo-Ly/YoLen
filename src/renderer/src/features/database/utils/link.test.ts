import { describe, expect, it } from 'vitest';
import type { DbConnectionConfig } from '@shared/types';
import { buildLookupSql, pickConnectionForLog } from './link';

/** 构造一个最小可用的连接配置（测试省略与选择逻辑无关的字段） */
function conn(over: Partial<DbConnectionConfig> & { id: string }): DbConnectionConfig {
  return {
    name: over.id,
    kind: 'mysql',
    host: 'db.local',
    port: 3306,
    user: 'root',
    password: '',
    databases: [],
    ...over
  };
}

describe('buildLookupSql', () => {
  it("值出现在输出中，且单引号被翻倍转义（O'Brien 不会截断语句）", () => {
    const sql = buildLookupSql("O'Brien");
    expect(sql).toContain("'O''Brien'");
    // 转义后不应残留会提前闭合字符串的裸单引号
    expect(sql).not.toContain("'O'Brien'");
  });

  it('source 的换行 / 控制字符被清洗为单行注释', () => {
    const sql = buildLookupSql('12345', 'line1\nline2\x1b[31mred');
    const lines = sql.split('\n');
    expect(lines[0].startsWith('-- 来自终端日志：')).toBe(true);
    expect(lines[0]).not.toContain('\n');
    expect(sql).not.toContain('\x1b');
    // 有 source：来自终端日志 / 定位值 / 补全提示 / SELECT 共 4 行
    expect(lines).toHaveLength(4);
  });

  it('无 source 时不输出「来自终端日志」注释行', () => {
    const lines = buildLookupSql('12345').split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.some((l) => l.includes('来自终端日志'))).toBe(false);
  });

  it('长度受限：超长 source / value 被截断', () => {
    const sql = buildLookupSql('x'.repeat(1000), 'y'.repeat(1000));
    expect(sql).not.toContain('x'.repeat(201));
    expect(sql).not.toContain('y'.repeat(201));
    expect(sql.length).toBeLessThan(900);
    expect(sql).toContain('表名');
    expect(sql).toContain('LIMIT 100;');
  });
});

describe('pickConnectionForLog', () => {
  it('规则 1：host 命中 sshHost 且已连接时优先选中（即便还有其它已连接连接）', () => {
    const a = conn({ id: 'a', host: 'target' });
    const b = conn({ id: 'b', host: 'other' });
    const c = conn({ id: 'c', host: 'third', kind: 'postgres' });
    expect(pickConnectionForLog([a, b, c], new Set(['a', 'b']), 'target')?.id).toBe('a');
  });

  it('规则 2：无 host 命中时，仅一个已连接连接即选它', () => {
    const a = conn({ id: 'a', host: 'x' });
    const b = conn({ id: 'b', host: 'y' });
    expect(pickConnectionForLog([a, b], new Set(['b']), 'z')?.id).toBe('b');
  });

  it('规则 3：无已连接连接时，只配置了一个可 SQL 连接就用它', () => {
    const a = conn({ id: 'a' });
    expect(pickConnectionForLog([a], new Set())?.id).toBe('a');
  });

  it('规则 4：多个可用连接且无法判断时返回 null', () => {
    const a = conn({ id: 'a', host: 'x' });
    const b = conn({ id: 'b', host: 'y' });
    expect(pickConnectionForLog([a, b], new Set(), undefined)).toBeNull();
    // 两个都已连接、也无 host 命中：仍无法判断
    expect(pickConnectionForLog([a, b], new Set(['a', 'b']), 'z')).toBeNull();
  });

  it('跳过无法执行 SQL 的连接（Redis 即便单个也不选）', () => {
    const r = conn({ id: 'r', kind: 'redis', host: 'target' });
    expect(pickConnectionForLog([r], new Set(['r']), 'target')).toBeNull();
    // 非 SQL 连接与 SQL 连接混排时，host 命中也不该选中非 SQL 连接
    const m = conn({ id: 'm', kind: 'mysql', host: 'other' });
    expect(pickConnectionForLog([r, m], new Set(['r']), undefined)?.id).toBe('m');
  });
});
