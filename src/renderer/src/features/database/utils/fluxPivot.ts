/**
 * Flux 结果透视（long → wide），纯函数、无 React/DOM 依赖。
 *
 * Flux 返回的是 annotated CSV 的 long 格式：每个数据点一行，取值统一放在 `_value`，
 * 靠 `_field` 区分字段。直接展示有两个问题：一是同一列混装 float/string/bool（不同
 * field 的值混排），二是同一时刻的多个字段散落在多行，看不出时序走势。
 * InfluxDB 官方 UI 默认就是透视后的宽表（每个 field 一列），这里对齐该视图。
 *
 * 分组键 = `_time` + 全部 tag 列（InfluxDB 的 series 就是 measurement + tag set，
 * 因此同键即同 series 的同一时刻，可以安全合并）。`_start` / `_stop` 是查询范围
 * 常量，不作为键也不展示（官方 UI 同样隐藏）。
 */

/** Flux 系统列：不参与 tag 分组，也不作为透视后的取值列。
 * `table` 是 annotated CSV 的表序号列（datatype long，非 `_` 前缀但同样不是用户 tag），
 * 漏排会混进宽表 tag 列与分组键（真实 CSV 表头为 `,result,table,_start,...`）。 */
const SYSTEM_COLUMNS = new Set([
  '_start',
  '_stop',
  '_time',
  '_measurement',
  '_field',
  '_value',
  'table'
]);

export interface FluxPivot {
  /** 宽表列序：_time（若有）→ tag 列 → field 列 */
  fields: string[];
  rows: Record<string, unknown>[];
  /** 取值列（即 `_field` 的取值集合，按首次出现顺序） */
  valueFields: string[];
  /** tag 列（非下划线开头的自定义列，按首次出现顺序） */
  tagFields: string[];
}

/**
 * Flux 系统列集合（含 annotated CSV 的 `result`/`table` 占位列）。
 * 导出供标签筛选等场景复用「哪些列不是用户 tag」的判定，勿在调用方另写一份。
 */
export const FLUX_SYSTEM_COLUMNS = SYSTEM_COLUMNS;

/**
 * 透视 Flux 结果行。结果里没有 `_field` 列（非 Flux 形状 / 已被聚合掉）时返回 null，
 * 调用方应回退到原始行视图而不是展示一张空表。
 */
export function pivotFluxRows(rows: Record<string, unknown>[]): FluxPivot | null {
  if (rows.length === 0) return null;
  const hasField = rows.some((r) => Object.prototype.hasOwnProperty.call(r, '_field'));
  if (!hasField) return null;

  const tagFields: string[] = [];
  const tagSeen = new Set<string>();
  const valueFields: string[] = [];
  const valueSeen = new Set<string>();
  let hasTime = false;

  for (const r of rows) {
    if (!hasTime && '_time' in r) hasTime = true;
    for (const k of Object.keys(r)) {
      if (SYSTEM_COLUMNS.has(k)) continue;
      if (!tagSeen.has(k)) {
        tagSeen.add(k);
        tagFields.push(k);
      }
    }
    const field = r._field;
    if (typeof field === 'string' && field && !valueSeen.has(field)) {
      valueSeen.add(field);
      valueFields.push(field);
    }
  }

  // 一行取值都没有（只有时间戳/标签）：透视没有意义，交给原始视图
  if (valueFields.length === 0) return null;

  const byKey = new Map<string, Record<string, unknown>>();
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    // 键按固定列序拼接（含缺失列占位），不同 tag 集的 series 不会误合并
    const parts: string[] = [];
    if (hasTime) parts.push(String(r._time ?? ''));
    for (const t of tagFields) parts.push(String(r[t] ?? ''));
    const key = parts.join('\u0000');

    let target = byKey.get(key);
    if (!target) {
      target = {};
      if (hasTime) target._time = r._time ?? '';
      for (const t of tagFields) {
        if (t in r) target[t] = r[t];
      }
      byKey.set(key, target);
      // 保持服务端返回顺序（已按 _time desc 排序），不在渲染层重排
      out.push(target);
    }
    const field = r._field;
    if (typeof field === 'string' && field) {
      const v = r._value;
      // 缺失取值补空串：与表格「缺失列留空」的既有约定一致
      target[field] = v ?? '';
    }
  }

  return {
    fields: [...(hasTime ? ['_time'] : []), ...tagFields, ...valueFields],
    rows: out,
    valueFields,
    tagFields
  };
}
