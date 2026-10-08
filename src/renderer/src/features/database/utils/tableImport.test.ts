import { describe, expect, it } from 'vitest';
import {
  checkImportFileSize,
  normalizeCell,
  parseCsvText,
  stripBom,
  suggestMapping,
  TABLE_IMPORT_MAX_FILE_BYTES,
  tableFromMatrix
} from './tableImport';

describe('stripBom / normalizeCell', () => {
  it('去掉 UTF-8 BOM', () => {
    expect(stripBom('\uFEFFid,name')).toBe('id,name');
    expect(stripBom('id,name')).toBe('id,name');
  });
  it('单元格归一：null/undefined → 空串；Date → ISO；对象 → JSON', () => {
    expect(normalizeCell(null)).toBe('');
    expect(normalizeCell(undefined)).toBe('');
    expect(normalizeCell(42)).toBe('42');
    expect(normalizeCell(true)).toBe('true');
    expect(normalizeCell(new Date('2024-01-01T00:00:00.000Z'))).toBe('2024-01-01T00:00:00.000Z');
    expect(normalizeCell({ a: 1 })).toBe('{"a":1}');
  });
});

describe('tableFromMatrix', () => {
  it('首行作表头，空表头用「列N」占位', () => {
    const t = tableFromMatrix([
      ['id', '', 'name'],
      ['1', 'x', 'alice']
    ]);
    expect(t.headers).toEqual(['id', '列2', 'name']);
    expect(t.rows).toEqual([['1', 'x', 'alice']]);
    expect(t.truncated).toBe(false);
  });
  it('列数不齐：缺列补空串、多列截断到表头宽度', () => {
    const t = tableFromMatrix([
      ['a', 'b', 'c'],
      ['1', '2'],
      ['1', '2', '3', '4']
    ]);
    expect(t.rows).toEqual([
      ['1', '2', ''],
      ['1', '2', '3']
    ]);
  });
  it('空矩阵', () => {
    expect(tableFromMatrix([])).toEqual({ headers: [], rows: [], truncated: false });
  });
  it('超过行数上限时截断并标记 truncated', () => {
    const matrix: unknown[][] = [['a'], ['1'], ['2'], ['3']];
    const t = tableFromMatrix(matrix, 2);
    expect(t.truncated).toBe(true);
    expect(t.rows).toHaveLength(2);
  });
});

describe('parseCsvText（papaparse 边界）', () => {
  it('引号内的逗号不拆列', async () => {
    const t = await parseCsvText('a,b\n"x,y",z');
    expect(t.headers).toEqual(['a', 'b']);
    expect(t.rows).toEqual([['x,y', 'z']]);
  });
  it('引号内的内嵌换行', async () => {
    const t = await parseCsvText('a,b\n"line1\nline2",z');
    expect(t.rows).toEqual([['line1\nline2', 'z']]);
  });
  it('引号成对转义（"" → "）', async () => {
    const t = await parseCsvText('a\n"say ""hi"""');
    expect(t.rows).toEqual([['say "hi"']]);
  });
  it('CRLF 换行', async () => {
    const t = await parseCsvText('a,b\r\n1,2\r\n3,4');
    expect(t.rows).toEqual([
      ['1', '2'],
      ['3', '4']
    ]);
  });
  it('BOM 前缀不影响首个表头名', async () => {
    const t = await parseCsvText('\uFEFFid,name\n1,alice');
    expect(t.headers).toEqual(['id', 'name']);
  });
  it('丢弃文件末尾空白行', async () => {
    const t = await parseCsvText('a,b\n1,2\n\n');
    expect(t.rows).toEqual([['1', '2']]);
  });
  it('行数上限截断', async () => {
    const t = await parseCsvText('a\n1\n2\n3', 2);
    expect(t.truncated).toBe(true);
    expect(t.rows).toHaveLength(2);
  });
});

describe('checkImportFileSize', () => {
  it('空文件与超限拒绝，正常通过', () => {
    expect(checkImportFileSize(0)).toBe('文件为空或无法读取');
    expect(checkImportFileSize(TABLE_IMPORT_MAX_FILE_BYTES + 1)).toContain('文件过大');
    expect(checkImportFileSize(1024)).toBeNull();
  });
});

describe('suggestMapping', () => {
  it('同名精确匹配', () => {
    expect(suggestMapping(['id', 'name'], ['id', 'name', 'age'])).toEqual([
      { source: 'id', target: 'id' },
      { source: 'name', target: 'name' }
    ]);
  });
  it('大小写不同的目标列也能匹配', () => {
    expect(suggestMapping(['ID'], ['id'])).toEqual([{ source: 'ID', target: 'id' }]);
  });
  it('无同名留空；同一目标列不重复匹配', () => {
    expect(suggestMapping(['unknown'], ['id'])).toEqual([{ source: 'unknown', target: '' }]);
    expect(suggestMapping(['name', 'NAME'], ['name'])).toEqual([
      { source: 'name', target: 'name' },
      { source: 'NAME', target: '' }
    ]);
  });
});
