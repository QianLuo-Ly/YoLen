import { describe, expect, it } from 'vitest';
import { toFluxRow, unionFields } from './fluxResult';

describe('toFluxRow', () => {
  const meta = { columns: [{ label: '_time' }, { label: '_value' }, { label: 'host' }] };

  it('按列名映射原始字符串值（不做数值强转，防大整数丢精度）', () => {
    expect(toFluxRow(['2026-01-01T00:00:00Z', '9007199254740993', 'a'], meta)).toEqual({
      _time: '2026-01-01T00:00:00Z',
      // 2^53+1 若经 +t 强转会被静默吞成 9007199254740992
      _value: '9007199254740993',
      host: 'a'
    });
  });

  it('values 短于 columns 时缺失值补空串', () => {
    expect(toFluxRow(['t'], meta)).toEqual({ _time: 't', _value: '', host: '' });
  });

  it('空 label 列跳过', () => {
    expect(toFluxRow(['x', 'y'], { columns: [{ label: '' }, { label: 'v' }] })).toEqual({ v: 'y' });
  });

  it('result 协议占位列过滤（恒空串，官方 UI 亦不展示）', () => {
    expect(
      toFluxRow(['', '0', 't', 'v'], {
        columns: [{ label: 'result' }, { label: 'table' }, { label: '_time' }, { label: '_value' }]
      })
    ).toEqual({ table: '0', _time: 't', _value: 'v' });
  });
});

describe('unionFields', () => {
  it('不同 series 的异构列集取并集，保持首次出现顺序', () => {
    expect(
      unionFields([
        { a: 1, b: 2 },
        { b: 3, c: 4 }
      ])
    ).toEqual(['a', 'b', 'c']);
  });
  it('空行集返回空数组', () => {
    expect(unionFields([])).toEqual([]);
  });
});
