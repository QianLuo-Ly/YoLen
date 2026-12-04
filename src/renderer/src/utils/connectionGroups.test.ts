// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { createConnectionGroupStore, UNGROUPED_GROUP_ID } from './connectionGroups';

interface FakeConn {
  id: string;
  name: string;
  groupId?: string;
}

/**
 * 建一套「连接 + 分组」的假 store：连接表用闭包数组模拟，行为与各模块的
 * connectionStore 一致（loadAll 返回拷贝、save 按 id 覆盖）。
 */
function setup(initial: FakeConn[] = []) {
  let conns = initial.map((c) => ({ ...c }));
  const store = createConnectionGroupStore<FakeConn>({
    storageKey: 'test.groups',
    changeEvent: 'test:groups-changed',
    connections: {
      loadAll: () => conns.map((c) => ({ ...c })),
      save: (conn) => {
        conns = conns.map((c) => (c.id === conn.id ? { ...conn } : c));
      }
    }
  });
  const childrenOf = (groupId: string) =>
    store
      .buildTree((c) => ({ id: c.id, name: c.name, description: '' }))
      .find((n) => n.id === groupId)?.children ?? [];
  return { store, conns: () => conns, childrenOf };
}

beforeEach(() => {
  localStorage.clear();
});

describe('连接侧栏分组', () => {
  it('旧数据（无 groupId）自动归入「未分组」，且未分组固定垫底', () => {
    const { store } = setup([
      { id: 'db_1', name: '旧连接A' },
      { id: 'db_2', name: '旧连接B' }
    ]);
    store.save({ id: 'grp_a', name: '生产' });

    const tree = store.buildTree((c) => ({ id: c.id, name: c.name, description: '' }));
    expect(tree.map((n) => n.name)).toEqual(['生产', '未分组']);
    expect(tree[1].children?.map((c) => c.id)).toEqual(['db_1', 'db_2']);
  });

  it('移动到分组后出现在该分组下，从未分组移除', () => {
    const { store, childrenOf } = setup([{ id: 'db_1', name: 'A' }]);
    store.save({ id: 'grp_a', name: '生产' });

    store.move('db_1', 'grp_a');
    expect(childrenOf('grp_a').map((c) => c.id)).toEqual(['db_1']);
    expect(childrenOf(UNGROUPED_GROUP_ID)).toEqual([]);

    store.move('db_1', null);
    expect(childrenOf(UNGROUPED_GROUP_ID).map((c) => c.id)).toEqual(['db_1']);
  });

  it('groupId 指向已删除的分组时回落到未分组（不做级联删除）', () => {
    const { store, conns } = setup([{ id: 'db_1', name: 'A', groupId: 'grp_gone' }]);
    const tree = store.buildTree((c) => ({ id: c.id, name: c.name, description: '' }));

    expect(tree).toHaveLength(1);
    expect(tree[0].id).toBe(UNGROUPED_GROUP_ID);
    expect(tree[0].children?.map((c) => c.id)).toEqual(['db_1']);
    // 读取时只回落展示，不改写用户数据
    expect(conns()[0].groupId).toBe('grp_gone');
  });

  it('删除分组：组内连接移回未分组，连接本身不丢', () => {
    const { store, childrenOf } = setup([
      { id: 'db_1', name: 'A' },
      { id: 'db_2', name: 'B' }
    ]);
    store.save({ id: 'grp_a', name: '生产' });
    store.move('db_1', 'grp_a');

    store.remove('grp_a');
    expect(store.loadAll()).toEqual([]);
    expect(childrenOf(UNGROUPED_GROUP_ID).map((c) => c.id)).toEqual(['db_1', 'db_2']);
  });

  it('既无连接也无分组时返回空列表（保留模块空状态，不甩空的「未分组」）', () => {
    const { store } = setup();
    expect(store.buildTree((c) => ({ id: c.id, name: c.name, description: '' }))).toEqual([]);
  });

  it('groupIdOf 过滤掉已失效的分组 id，供移动弹窗高亮当前分组', () => {
    const { store } = setup([{ id: 'db_1', name: 'A' }]);
    store.save({ id: 'grp_a', name: '生产' });

    expect(store.groupIdOf('db_1')).toBeNull();
    store.move('db_1', 'grp_a');
    expect(store.groupIdOf('db_1')).toBe('grp_a');
    store.remove('grp_a');
    expect(store.groupIdOf('db_1')).toBeNull();
  });

  it('firstConnectionId 跳过分组容器，按「分组顺序 → 未分组」取第一个连接', () => {
    const { store } = setup([
      { id: 'db_1', name: '未分组连接' },
      { id: 'db_2', name: '生产连接' }
    ]);
    store.save({ id: 'grp_a', name: '生产' });
    store.move('db_2', 'grp_a');

    expect(store.firstConnectionId()).toBe('db_2');
  });

  it('只有分组没有连接时 firstConnectionId 返回 null（不能把分组 id 当选中项）', () => {
    const { store } = setup();
    store.save({ id: 'grp_a', name: '生产' });

    expect(store.buildTree((c) => ({ id: c.id, name: c.name, description: '' }))).toHaveLength(2);
    // 调用方（App 切换模块）据此不选中任何条目：拿分组 id 去开会话会开出一个空会话标签
    expect(store.firstConnectionId()).toBeNull();
  });
});
