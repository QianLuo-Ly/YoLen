/**
 * Flux 查询结果行处理纯函数（无 electron 依赖，可 vitest 直接单测）。
 *
 * InfluxDB 2.x 查询返回 annotated CSV，驱动按行给出 values[]（原始字符串）与
 * tableMeta（本表的列定义）。行对象取**原始字符串**而非驱动默认的 toObject：
 * toObject 会把 long/unsignedLong 列 `+t` 强转 number，超过 2^53 的纳秒时间戳 /
 * 大整数静默丢精度（与 ClickHouse 的 64 位整数引号输出、MySQL 的 bigNumberStrings
 * 是同一取舍——展示保真优先于数值便利）。
 */

/** 驱动 FluxTableMetaData 的最小结构（强类型 cast，不依赖驱动类型声明） */
export interface FluxTableMetaLike {
  columns: ReadonlyArray<{ label: string }>;
}

/**
 * 单行 annotated CSV → 行对象：列名 → 原始字符串值。
 * values 长度可能短于 columns（CSV 尾部空缺），缺失补空串。
 */
export function toFluxRow(values: string[], tableMeta: FluxTableMetaLike): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  const cols = tableMeta.columns;
  for (let i = 0; i < cols.length; i++) {
    const label = cols[i]?.label;
    // `result` 列恒为空串（annotated CSV 协议占位，InfluxDB 官方 UI 同样不展示），过滤降噪
    if (label && label !== 'result') row[label] = values[i] ?? '';
  }
  return row;
}

/**
 * 行对象集合 → 列名并集（按首次出现顺序）。
 * Flux 一次查询可返回多张表（不同 series 的 tag 列集不同），取并集供表格渲染；
 * 缺失列的单元格留空。
 */
export function unionFields(rows: Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        fields.push(k);
      }
    }
  }
  return fields;
}
