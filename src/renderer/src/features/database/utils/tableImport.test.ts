import { describe, expect, it } from 'vitest';
import {
  checkImportFileSize,
  decodeTableText,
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

describe('decodeTableText 表格文件编码', () => {
  const ascii = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'));

  it('UTF-8（带 BOM）→ 表头不带不可见前缀，中文正常', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...ascii('姓名,年龄\n张三,20\n')]);
    const parsed = await parseCsvText(decodeTableText(bytes));
    expect(parsed.headers).toEqual(['姓名', '年龄']);
    expect(parsed.rows[0]).toEqual(['张三', '20']);
  });

  it('UTF-16LE（Excel「Unicode 文本」）→ 按 BOM 判字节序', async () => {
    const body = Buffer.from('姓名,年龄\n张三,20\n', 'utf16le');
    const bytes = new Uint8Array([0xff, 0xfe, ...body]);
    const parsed = await parseCsvText(decodeTableText(bytes));
    expect(parsed.headers).toEqual(['姓名', '年龄']);
    expect(parsed.rows[0]).toEqual(['张三', '20']);
  });

  it('UTF-16BE → 按 BOM 判字节序，不产生替换字符', async () => {
    const le = Buffer.from('姓名,年龄\n张三,20\n', 'utf16le');
    const be = Buffer.alloc(le.length);
    for (let i = 0; i < le.length; i += 2) {
      be[i] = le[i + 1]!;
      be[i + 1] = le[i]!;
    }
    const bytes = new Uint8Array([0xfe, 0xff, ...be]);
    const parsed = await parseCsvText(decodeTableText(bytes));
    expect(parsed.headers).toEqual(['姓名', '年龄']);
    expect(decodeTableText(bytes)).not.toContain('\ufffd');
  });

  it('GBK（中文 Windows Excel ANSI CSV）→ 回退 GB18030，中文不乱码', async () => {
    // 姓名,年龄\n张三,20\n 的 GBK 字节（姓名=D0D5 C3FB，年龄=C4EA C1E4，张三=D5C5 C8FD）
    const bytes = new Uint8Array([
      0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xc4, 0xea, 0xc1, 0xe4, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c,
      0x32, 0x30, 0x0a
    ]);
    const text = decodeTableText(bytes);
    expect(text).not.toContain('\ufffd');
    const parsed = await parseCsvText(text);
    expect(parsed.headers).toEqual(['姓名', '年龄']);
    expect(parsed.rows[0]).toEqual(['张三', '20']);
  });

  it('纯 ASCII 不走 GB18030 回退', () => {
    expect(decodeTableText(ascii('id,name\n1,alice\n'))).toBe('id,name\n1,alice\n');
  });
});
