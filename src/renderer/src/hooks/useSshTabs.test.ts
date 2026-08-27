import { describe, expect, it } from 'vitest';
import { computeTabsAfterClose, type SshTabsState } from './useSshTabs';

describe('computeTabsAfterClose（关闭标签后的标签状态）', () => {
  const three: SshTabsState = { tabs: ['a', 'b', 'c'], activeId: 'b' };

  it('关闭非激活标签：标签移除，激活标签不变', () => {
    expect(computeTabsAfterClose(three, 'a')).toEqual({ tabs: ['b', 'c'], activeId: 'b' });
    expect(computeTabsAfterClose(three, 'c')).toEqual({ tabs: ['a', 'b'], activeId: 'b' });
  });

  it('关闭激活标签：激活左邻（无左邻取右邻）', () => {
    // 中间标签 → 左邻 a
    expect(computeTabsAfterClose(three, 'b')).toEqual({ tabs: ['a', 'c'], activeId: 'a' });
    // 首标签 → 右邻 b
    expect(computeTabsAfterClose(three, 'a')).toEqual({ tabs: ['b', 'c'], activeId: 'b' });
    // 尾标签 → 左邻 b
    expect(computeTabsAfterClose(three, 'c')).toEqual({ tabs: ['a', 'b'], activeId: 'b' });
  });

  it('关闭最后一个标签：标签清空、激活置空', () => {
    expect(computeTabsAfterClose({ tabs: ['a'], activeId: 'a' }, 'a')).toEqual({
      tabs: [],
      activeId: null
    });
  });

  it('关闭不在列表中的 id：状态保持不变', () => {
    expect(computeTabsAfterClose(three, 'x')).toEqual(three);
  });
});
