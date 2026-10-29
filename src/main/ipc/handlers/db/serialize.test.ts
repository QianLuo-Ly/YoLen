import { describe, expect, it } from 'vitest';
import { normalizeRows, QUERY_ROW_LIMIT, sanitize, toRows } from './serialize';

describe('sanitize', () => {
  it('BigInt → 字符串', () => {
    expect(sanitize(123n)).toBe('123');
  });
  it('Date → ISO 字符串', () => {
    expect(sanitize(new Date('2026-08-01T00:00:00Z'))).toBe('2026-08-01T00:00:00.000Z');
  });
  it('小 Buffer → 0x hex', () => {
    expect(sanitize(Buffer.from([0xde, 0xad]))).toBe('0xdead');
  });
  it('大 Buffer（>64KB）→ 截断标记 + 前缀摘要', () => {
    const big = Buffer.alloc(64 * 1024 + 1, 0xab);
    const out = sanitize(big) as string;
    expect(out.startsWith('[BLOB 已截断: 65537 bytes] 0x')).toBe(true);
    expect(out.length).toBeLessThan(200); // 绝不全量过 IPC
  });
  it('超长字符串（>64KB）→ 截断标记 + 保留前缀', () => {
    const big = 'x'.repeat(64 * 1024 + 1);
    const out = sanitize(big) as string;
    expect(out.startsWith('[文本已截断: 65537 bytes]')).toBe(true);
    expect(out.slice(0, 120)).toContain('xxx');
    expect(out.length).toBeLessThan(200);
  });
  it('多字节文本按**字节**判限：3 万汉字（≈90KB）虽不足 64K 字符也必须截断', () => {
    // 回归：旧实现拿 value.length（UTF-16 单元）比 CELL_MAX_BYTES（字节），
    // 中文每字 3 字节，长度判据永远不触发，导致 ≈90KB 的单元格全量过 IPC
    const cjk = '中'.repeat(30_000);
    expect(cjk.length).toBeLessThan(64 * 1024); // 字符数没超
    expect(Buffer.byteLength(cjk)).toBeGreaterThan(64 * 1024); // 字节数超了
    const out = sanitize(cjk) as string;
    expect(out.startsWith('[文本已截断: 90000 bytes]')).toBe(true);
  });
  it('未超字节上限的多字节文本原样返回（不误伤）', () => {
    const cjk = '中'.repeat(1000); // 3000 字节
    expect(sanitize(cjk)).toBe(cjk);
  });
  it('嵌套对象 / 数组递归处理', () => {
    expect(sanitize({ a: 1n, b: [new Date(0)] })).toEqual({
      a: '1',
      b: ['1970-01-01T00:00:00.000Z']
    });
  });
  it('transform 钩子（如 Mongo ObjectId → hex）递归生效', () => {
    const toHex = (v: unknown) =>
      typeof v === 'object' && v !== null && 'hex' in v ? (v as { hex: string }).hex : v;
    expect(sanitize({ _id: { hex: 'abc123' } }, toHex)).toEqual({ _id: 'abc123' });
  });
});

describe('toRows', () => {
  it('SCAN 结果 [cursor, keys[]] → key 列', () => {
    expect(toRows(['12', ['a', 'b']])).toEqual({
      fields: ['key'],
      rows: [{ key: 'a' }, { key: 'b' }],
      rowCount: 2
    });
  });
  it('普通数组 → value 列（非 SCAN 形状）', () => {
    expect(toRows([1, 2])).toEqual({
      fields: ['value'],
      rows: [{ value: 1 }, { value: 2 }],
      rowCount: 2
    });
  });
  it('对象 → 键作字段（值经 sanitize）', () => {
    expect(toRows({ a: 1n })).toEqual({ fields: ['a'], rows: [{ a: '1' }], rowCount: 1 });
  });
  it('原始值 → result 列', () => {
    expect(toRows('ok')).toEqual({ fields: ['result'], rows: [{ result: 'ok' }], rowCount: 1 });
  });
});

describe('normalizeRows', () => {
  it('结果归一化：sanitize 序列化 + 字段透传', () => {
    expect(normalizeRows([{ id: 1n }, { id: 2 }], ['id'])).toEqual({
      fields: ['id'],
      rows: [{ id: '1' }, { id: 2 }],
      rowCount: 2,
      hasMore: false
    });
  });
  it('超过 QUERY_ROW_LIMIT 截断并置 hasMore', () => {
    const rows = Array.from({ length: QUERY_ROW_LIMIT + 10 }, (_, i) => ({ i }));
    const res = normalizeRows(rows, ['i']);
    expect(res.rows.length).toBe(QUERY_ROW_LIMIT);
    expect(res.hasMore).toBe(true);
  });

  it('截断发生在序列化之前：越界行不参与 sanitize（不白付 hex/BigInt 转换）', () => {
    const rows: unknown[] = [{ i: 0 }];
    for (let i = 1; i < QUERY_ROW_LIMIT; i += 1) rows.push({ i });
    // 越界行塞一个会抛异常的 getter：若实现是「先全量 sanitize 再 slice」，这里必炸
    rows.push({
      get i(): number {
        throw new Error('越界行不应被序列化');
      }
    });
    expect(() => normalizeRows(rows, ['i'])).not.toThrow();
  });
});
