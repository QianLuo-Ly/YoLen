import { describe, expect, it } from 'vitest';
import { pivotFluxRows } from './fluxPivot';

/** 构造一行 long 格式数据（Flux annotated CSV 的典型形状） */
function row(
  time: string,
  tags: Record<string, string>,
  field: string,
  value: unknown
): Record<string, unknown> {
  return {
    _start: '2026-10-20T00:00:00Z',
    _stop: '2026-10-21T00:00:00Z',
    _time: time,
    _measurement: 'cpu',
    _field: field,
    _value: value,
    ...tags
  };
}

describe('pivotFluxRows', () => {
  it('同一时刻的多字段合并为一行，字段成为列', () => {
    const p = pivotFluxRows([
      row('2026-10-21T00:00:01Z', { host: 'a' }, 'usage_idle', '95.1'),
      row('2026-10-21T00:00:01Z', { host: 'a' }, 'usage_user', '4.9'),
      row('2026-10-21T00:00:02Z', { host: 'a' }, 'usage_idle', '96.0'),
      row('2026-10-21T00:00:02Z', { host: 'a' }, 'usage_user', '4.0')
    ]);
    expect(p).not.toBeNull();
    expect(p!.fields).toEqual(['_time', 'host', 'usage_idle', 'usage_user']);
    expect(p!.rows).toEqual([
      { _time: '2026-10-21T00:00:01Z', host: 'a', usage_idle: '95.1', usage_user: '4.9' },
      { _time: '2026-10-21T00:00:02Z', host: 'a', usage_idle: '96.0', usage_user: '4.0' }
    ]);
  });

  it('不同 tag 值的 series 不合并（同时间点各自一行）', () => {
    const p = pivotFluxRows([
      row('2026-10-21T00:00:01Z', { host: 'a' }, 'usage_idle', '95.1'),
      row('2026-10-21T00:00:01Z', { host: 'b' }, 'usage_idle', '90.0')
    ]);
    expect(p!.rows).toHaveLength(2);
    expect(p!.rows.map((r) => r.host)).toEqual(['a', 'b']);
    expect(p!.tagFields).toEqual(['host']);
  });

  it('tag 集不同的 series 不因缺失列误合并', () => {
    const p = pivotFluxRows([
      { _time: 't1', _field: 'v', _value: '1', host: 'a' },
      { _time: 't1', _field: 'v', _value: '2', host: 'a', cpu: '0' }
    ]);
    expect(p!.rows).toHaveLength(2);
    expect(p!.fields).toEqual(['_time', 'host', 'cpu', 'v']);
  });

  it('annotated CSV 的 table 序号列不进 tag 列也不进分组键（真实 CSV 表头含 result,table,...）', () => {
    const p = pivotFluxRows([
      { ...row('t1', { host: 'a' }, 'v', '1'), table: '0' },
      { ...row('t1', { host: 'a' }, 'w', '2'), table: '0' }
    ]);
    expect(p!.tagFields).toEqual(['host']);
    expect(p!.fields).toEqual(['_time', 'host', 'v', 'w']);
    expect(p!.rows).toEqual([{ _time: 't1', host: 'a', v: '1', w: '2' }]);
  });

  it('_start / _stop / _measurement 不进列也不进分组键', () => {
    const p = pivotFluxRows([
      row('t1', {}, 'v', '1'),
      { _start: 'x', _stop: 'y', _time: 't1', _measurement: 'other', _field: 'v', _value: '2' }
    ]);
    // 同为 t1 且无 tag：属于同一 series 同一时刻（measurement 已被预览脚本过滤为单一值）
    expect(p!.fields).toEqual(['_time', 'v']);
    expect(p!.rows).toHaveLength(1);
    expect(p!.rows[0].v).toBe('2');
  });

  it('无 _time 的聚合结果按 tag 分组合并', () => {
    const p = pivotFluxRows([
      { _field: 'count', _value: '10', host: 'a' },
      { _field: 'max', _value: '99', host: 'a' }
    ]);
    expect(p!.fields).toEqual(['host', 'count', 'max']);
    expect(p!.rows).toEqual([{ host: 'a', count: '10', max: '99' }]);
  });

  it('缺失取值补空串（不产生 undefined 单元格）', () => {
    const p = pivotFluxRows([
      { _time: 't1', _field: 'a', _value: '1' },
      { _time: 't1', _field: 'b' }
    ]);
    expect(p!.rows[0]).toEqual({ _time: 't1', a: '1', b: '' });
  });

  it('非 Flux 形状（无 _field）返回 null，调用方回退原始视图', () => {
    expect(pivotFluxRows([{ id: 1, name: 'x' }])).toBeNull();
    expect(pivotFluxRows([])).toBeNull();
    // 有 _field 列但没有任何 field 取值：同样不可透视
    expect(pivotFluxRows([{ _time: 't1', _field: '' }])).toBeNull();
  });

  it('保留服务端返回顺序（已按 _time desc 排序）', () => {
    const p = pivotFluxRows([
      row('2026-10-21T00:00:03Z', {}, 'v', '3'),
      row('2026-10-21T00:00:02Z', {}, 'v', '2'),
      row('2026-10-21T00:00:01Z', {}, 'v', '1')
    ]);
    expect(p!.rows.map((r) => r._time)).toEqual([
      '2026-10-21T00:00:03Z',
      '2026-10-21T00:00:02Z',
      '2026-10-21T00:00:01Z'
    ]);
  });
});
