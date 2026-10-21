import { describe, expect, it } from 'vitest';
import type { DbImportRequest } from '@shared/types';
import { checkImportRequest, IMPORT_COLUMNS_MAX, IMPORT_ROWS_MAX } from './validate';

/** 构造一个合法请求，用例按需覆盖字段 */
function valid(overrides: Partial<DbImportRequest> = {}): DbImportRequest {
  return {
    connectionId: 'conn-1',
    database: 'shop',
    schema: 'public',
    table: 'orders',
    mappings: [
      { source: 'id', target: 'id' },
      { source: 'skip', target: '' }
    ],
    rows: [
      ['1', 'x'],
      ['2', 'y']
    ],
    mode: 'append',
    ...overrides
  };
}

describe('checkImportRequest', () => {
  it('合法请求通过', () => {
    expect(checkImportRequest(valid())).toBeNull();
    expect(checkImportRequest(valid({ mode: 'truncate', database: undefined }))).toBeNull();
  });
  it('非对象拒绝', () => {
    expect(checkImportRequest(null)).toBe('导入请求不合法');
    expect(checkImportRequest('x')).toBe('导入请求不合法');
  });
  it('连接 id / 表名缺失或非法', () => {
    expect(checkImportRequest(valid({ connectionId: '' }))).toBe('连接 id不能为空');
    expect(checkImportRequest(valid({ table: '' }))).toBe('表名不能为空');
  });
  it('mode 白名单', () => {
    expect(checkImportRequest(valid({ mode: 'delete' as unknown as 'append' }))).toContain(
      '不支持的导入模式'
    );
  });
  it('mappings 结构校验：空 / 非数组 / 项非法 / 目标列重复 / 全忽略', () => {
    expect(checkImportRequest(valid({ mappings: [] }))).toBe('列映射不能为空');
    expect(checkImportRequest(valid({ mappings: undefined as unknown as [] }))).toBe(
      '列映射不合法'
    );
    expect(
      checkImportRequest(
        valid({
          mappings: [
            { source: 'a', target: 'a' },
            { source: 'b', target: 'a' }
          ]
        })
      )
    ).toBe('目标列重复：a');
    expect(
      checkImportRequest(
        valid({
          mappings: [
            { source: 'a', target: '' },
            { source: 'b', target: '' }
          ]
        })
      )
    ).toBe('至少需要映射一列');
  });
  it('mappings 数量上限', () => {
    const many = Array.from({ length: IMPORT_COLUMNS_MAX + 1 }, (_, i) => ({
      source: `s${i}`,
      target: `t${i}`
    }));
    expect(checkImportRequest(valid({ mappings: many }))).toContain('列映射过多');
  });
  it('rows 结构校验：非数组行 / 列数超映射', () => {
    expect(checkImportRequest(valid({ rows: [['1'], 'bad' as unknown as string[]] }))).toBe(
      '行数据不合法（每行必须是数组）'
    );
    expect(
      checkImportRequest(
        valid({ rows: [['1', 'x', 'extra']] as unknown as DbImportRequest['rows'] })
      )
    ).toBe('行数据的列数超过映射数量');
  });
  it('行数上限', () => {
    const rows = Array.from({ length: IMPORT_ROWS_MAX + 1 }, () => ['1', 'x']);
    expect(checkImportRequest(valid({ rows }))).toContain('单次导入行数超限');
  });
  it('单元格类型与长度校验', () => {
    expect(checkImportRequest(valid({ rows: [[1 as unknown as string, 'x']] }))).toBe(
      '单元格值类型不合法'
    );
    expect(checkImportRequest(valid({ rows: [['a'.repeat(1024 * 1024 + 1), 'x']] }))).toBe(
      '存在超长单元格（上限 1MB）'
    );
  });
});
