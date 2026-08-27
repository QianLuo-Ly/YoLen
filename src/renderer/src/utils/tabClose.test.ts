import { describe, expect, it } from 'vitest';
import { computeTabsAfterClose } from './tabClose';

describe('computeTabsAfterClose（关闭标签后的标签状态，全模块共用策略）', () => {
  const tabs = ['a', 'b', 'c'].map((id) => ({ id }));

  it('关闭非激活标签：激活标签不变，数组移除该标签', () => {
    const r = computeTabsAfterClose(tabs, 'b', 'a');
    expect(r.tabs.map((t) => t.id)).toEqual(['b', 'c']);
    expect(r.activeId).toBe('b');
  });

  it('关闭激活标签：激活左邻（无左邻取右邻，再无可选则 null）', () => {
    // b 的左邻是 a
    const r1 = computeTabsAfterClose(tabs, 'b', 'b');
    expect(r1.tabs.map((t) => t.id)).toEqual(['a', 'c']);
    expect(r1.activeId).toBe('a');
    // 首标签 a → 右邻 b
    const r2 = computeTabsAfterClose(tabs, 'a', 'a');
    expect(r2.activeId).toBe('b');
    // 末标签 c → 左邻 b
    const r3 = computeTabsAfterClose(tabs, 'c', 'c');
    expect(r3.activeId).toBe('b');
  });

  it('关闭唯一标签：激活置空', () => {
    const r = computeTabsAfterClose([{ id: 'a' }], 'a', 'a');
    expect(r.tabs).toEqual([]);
    expect(r.activeId).toBeNull();
  });

  it('关闭不存在的标签：状态不变', () => {
    const r = computeTabsAfterClose(tabs, 'b', 'x');
    expect(r.tabs.map((t) => t.id)).toEqual(['a', 'b', 'c']);
    expect(r.activeId).toBe('b');
  });

  it('激活为 null 时关闭标签：激活保持 null', () => {
    const r = computeTabsAfterClose(tabs, null, 'a');
    expect(r.activeId).toBeNull();
  });
});
