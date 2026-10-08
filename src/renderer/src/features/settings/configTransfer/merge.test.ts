import { describe, expect, it } from 'vitest';
import { mergeEntries, mergeValue } from './merge';

interface Row {
  id: string;
  name: string;
}

/** 固定 id 生成器，便于断言（替代随机 uuid） */
function seqIds(): () => string {
  let n = 0;
  return () => `new_${++n}`;
}

const hooks = {
  makeId: seqIds(),
  getName: (item: Row) => item.name,
  setName: (item: Row, name: string): Row => ({ ...item, name })
};

describe('mergeEntries（按 id 冲突合并，三种策略）', () => {
  const existing: Row[] = [
    { id: 'a', name: '现有A' },
    { id: 'b', name: '现有B' }
  ];

  it('skip：同 id 保留旧值、非冲突条目照常新增', () => {
    const incoming: Row[] = [
      { id: 'a', name: '新A' },
      { id: 'c', name: '新C' }
    ];
    const result = mergeEntries(existing, incoming, 'skip', hooks);
    expect(result.skipped).toBe(1);
    expect(result.imported).toBe(1);
    expect(result.toSave).toEqual([{ id: 'c', name: '新C' }]);
  });

  it('overwrite：同 id 用新值替换（保留原 id）', () => {
    const incoming: Row[] = [{ id: 'a', name: '新A' }];
    const result = mergeEntries(existing, incoming, 'overwrite', hooks);
    expect(result.skipped).toBe(0);
    expect(result.imported).toBe(1);
    expect(result.toSave).toEqual([{ id: 'a', name: '新A' }]);
  });

  it('duplicate：同 id 另存为新条目（新 id + 「（导入）」后缀）', () => {
    const incoming: Row[] = [{ id: 'a', name: '新A' }];
    const result = mergeEntries(existing, incoming, 'duplicate', hooks);
    expect(result.skipped).toBe(0);
    expect(result.toSave).toHaveLength(1);
    expect(result.toSave[0].id).not.toBe('a');
    expect(result.toSave[0].name).toBe('新A（导入）');
  });

  it('duplicate：非冲突条目保持原 id（不无谓改名）', () => {
    const incoming: Row[] = [{ id: 'c', name: '新C' }];
    const result = mergeEntries(existing, incoming, 'duplicate', hooks);
    expect(result.toSave).toEqual([{ id: 'c', name: '新C' }]);
  });

  it('无 id 的条目分配新 id（provider 未提供 id 时）', () => {
    const incoming: Row[] = [{ id: '', name: '无id' }];
    const result = mergeEntries(existing, incoming, 'skip', hooks);
    expect(result.toSave[0].id.startsWith('new_')).toBe(true);
    expect(result.toSave[0].name).toBe('无id');
  });

  it('不修改入参数组', () => {
    const incoming: Row[] = [{ id: 'a', name: '新A' }];
    const before = JSON.stringify(incoming);
    mergeEntries(existing, incoming, 'overwrite', hooks);
    expect(JSON.stringify(incoming)).toBe(before);
  });
});

describe('mergeValue（标量/对象合并）', () => {
  it('skip：目标已有值时跳过', () => {
    expect(mergeValue('dark', 'light', 'skip')).toEqual({ imported: 0, skipped: 1 });
  });

  it('skip：目标为空时写入', () => {
    expect(mergeValue(null, 'light', 'skip')).toEqual({
      value: 'light',
      imported: 1,
      skipped: 0
    });
  });

  it('overwrite / duplicate：标量整体替换', () => {
    expect(mergeValue('dark', 'light', 'overwrite')).toEqual({
      value: 'light',
      imported: 1,
      skipped: 0
    });
    expect(mergeValue('dark', 'light', 'duplicate').value).toBe('light');
  });
});
