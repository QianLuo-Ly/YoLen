/**
 * 数据库结果序列化纯函数（无 electron 依赖，可 vitest 直接单测）：
 * 行数据安全序列化（BigInt/Date/Buffer/超长文本截断）与查询结果归一化。
 */

/**
 * 查询结果行数硬上限：防大表全量拉取冻结内存/UI。
 *
 * 注意它**不是**驱动侧的取数上限：mysql2 / pg / mssql 的 `query()` 都会先把结果整体
 * 缓冲在内存里再交给我们，因此本上限只能保证「不把大结果塞进 IPC 和渲染层」。
 * 真正的内存峰值仍取决于驱动缓冲（要根治需改流式 API，涉及四种驱动的取数语义，单独排期）。
 */
export const QUERY_ROW_LIMIT = 1000;

/** 单元格序列化上限（字节）：超长 BLOB/文本截断为标记，防大值全量过 IPC 打爆内存 */
const CELL_MAX_BYTES = 64 * 1024;
/** BLOB 转 `0x` + hex 后体积翻倍，原始 Buffer 最多取一半上限（32KB），按最终序列化字节数判限 */
const BLOB_HEX_MAX_BYTES = CELL_MAX_BYTES / 2;
/** 截断标记中保留的前缀长度：Buffer 保留 CELL_PREFIX_LEN/2 字节的 hex（64 字符），字符串保留 64 字符 */
const CELL_PREFIX_LEN = 64;
/**
 * 单个 UTF-16 单元（`String#length` 的计数单位）在 UTF-8 下最多占几字节。
 * 最坏情况是 BMP 内的 3 字节字符（如汉字）；补充平面字符 4 字节但占 2 个单元，仍是 2 字节/单元。
 * 用于「不实际编码也能给出字节数上界」，避免为每个短字符串调用 Buffer.byteLength。
 */
const UTF8_MAX_BYTES_PER_UNIT = 3;

/** 行数据安全序列化：BigInt/Date/Buffer 等转为 IPC 可克隆的值 */
export function sanitize(value: unknown, transform?: (v: unknown) => unknown): unknown {
  // transform 钩子：类型实例 → 可序列化值（如 Mongo ObjectId → 24 位 hex 字符串），递归处处生效
  if (transform) {
    const t = transform(value);
    if (t !== value) return sanitize(t, transform);
  }
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) {
    // 按最终序列化字节数判限：hex 后长度 ≈ 2 × 原始长度，超限只保留标记 + 前缀 hex 摘要
    if (value.length > BLOB_HEX_MAX_BYTES) {
      return `[BLOB 已截断: ${value.length} bytes] 0x${value
        .subarray(0, CELL_PREFIX_LEN / 2)
        .toString('hex')}…`;
    }
    return `0x${value.toString('hex')}`;
  }
  if (Array.isArray(value)) return value.map((v) => sanitize(v, transform));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitize(v, transform)])
    );
  }
  if (typeof value === 'string') {
    // 超长文本截断：>64KB 的单元格只保留标记 + 前缀，防 IPC 大包
    // （大值单元格在展示层明确标注已截断，编辑/导出如需原值请用 SQL 单独拉取）
    //
    // 单位必须一致：CELL_MAX_BYTES 是**字节**，而 value.length 是 UTF-16 单元数。
    // 此前直接拿 length 比字节数，导致 64K 个中文字符（≈192KB）被判为「没超限」全量过 IPC。
    // 快路径先做上界估算（任意字符 UTF-8 编码 ≤ 3 字节/单元，含代理对的 4 字节/2 单元情形），
    // 只有可能越界时才真正算 byteLength —— 短单元格零额外开销。
    if (value.length * UTF8_MAX_BYTES_PER_UNIT > CELL_MAX_BYTES) {
      const bytes = Buffer.byteLength(value);
      if (bytes > CELL_MAX_BYTES) {
        return `[文本已截断: ${bytes} bytes] ${value.slice(0, CELL_PREFIX_LEN)}…`;
      }
    }
    return value;
  }
  return value;
}

/** 简单值 → 通用表格结构（redis 命令结果 / 文档等非关系型数据归一化） */
export function toRows(value: unknown): {
  fields: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
} {
  if (Array.isArray(value)) {
    // SCAN 结果 [cursor, keys[]]（ioredis cursor 为字符串）
    if (
      value.length === 2 &&
      (typeof value[0] === 'string' || typeof value[0] === 'number') &&
      Array.isArray(value[1]) &&
      (value[1] as unknown[]).every((v) => typeof v === 'string')
    ) {
      const keys = value[1] as string[];
      return { fields: ['key'], rows: keys.map((k) => ({ key: k })), rowCount: keys.length };
    }
    return {
      fields: ['value'],
      rows: (value as unknown[]).map((v) => ({ value: sanitize(v) })),
      rowCount: (value as unknown[]).length
    };
  }
  if (value !== null && typeof value === 'object') {
    const obj = sanitize(value) as Record<string, unknown>;
    const keys = Object.keys(obj);
    return { fields: keys, rows: [obj], rowCount: 1 };
  }
  return { fields: ['result'], rows: [{ result: value }], rowCount: 1 };
}

function limitRows<T>(rows: T[]): T[] {
  return rows.length > QUERY_ROW_LIMIT ? rows.slice(0, QUERY_ROW_LIMIT) : rows;
}

/**
 * 关系型查询结果归一化：行数截断 + sanitize 序列化 + 结果组装（mysql/pg/mssql 共用）。
 * fields 由调用方提供（驱动字段名或行键并集）；截断时置 hasMore 供渲染层提示。
 *
 * **先截断再序列化**：此前是「全量 sanitize → 再 slice」，等于把即将丢弃的几十万行也逐行
 * 走一遍 BigInt/Date 转换与 Buffer→hex 编码（大 BLOB 的 hex 是翻倍体积），
 * 内存峰值和 CPU 都白付。顺序调换后语义完全不变（被截掉的行本来就不返回）。
 */
export function normalizeRows(
  rows: unknown[],
  fieldNames: string[]
): { fields: string[]; rows: Record<string, unknown>[]; rowCount: number; hasMore?: boolean } {
  const truncated = rows.length > QUERY_ROW_LIMIT;
  const capped = limitRows(rows).map((r) => sanitize(r) as Record<string, unknown>);
  return { fields: fieldNames, rows: capped, rowCount: capped.length, hasMore: truncated };
}
