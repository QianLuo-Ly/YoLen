import { describe, expect, it } from 'vitest';
import { fuzzyMatch, rankByFuzzy } from './fuzzy';

describe('fuzzyMatch', () => {
  it('空查询视为全部命中且无高亮', () => {
    expect(fuzzyMatch('', 'users')).toEqual({ score: 0, positions: [] });
    expect(fuzzyMatch('   ', 'users')).toEqual({ score: 0, positions: [] });
  });

  it('完整子串命中并给出对应高亮位置', () => {
    const m = fuzzyMatch('user', 'user_table');
    expect(m).not.toBeNull();
    expect(m?.positions).toEqual([0, 1, 2, 3]);
  });

  it('支持跳字（子序列）命中：usrlst → user_list', () => {
    // user_list 下标：u0 s1 e2 r3 _4 l5 i6 s7 t8 → u s r l s t 命中 0 1 3 5 7 8
    const m = fuzzyMatch('usrlst', 'user_list');
    expect(m).not.toBeNull();
    expect(m?.positions).toEqual([0, 1, 3, 5, 7, 8]);
  });

  it('字符顺序不符则不命中', () => {
    expect(fuzzyMatch('resu', 'user')).toBeNull();
  });

  it('缺少字符不命中', () => {
    expect(fuzzyMatch('userx', 'user')).toBeNull();
  });

  it('大小写不敏感', () => {
    expect(fuzzyMatch('USER', 'user_table')).not.toBeNull();
    expect(fuzzyMatch('user', 'USER_TABLE')).not.toBeNull();
  });

  it('中文可直接命中', () => {
    const m = fuzzyMatch('订单', '订单主表');
    expect(m?.positions).toEqual([0, 1]);
  });

  it('连续命中得分高于同等长度的离散命中', () => {
    const consecutive = fuzzyMatch('user', 'user_xx');
    const scattered = fuzzyMatch('user', 'u_x_s_x_e_x_r');
    expect(consecutive?.score ?? 0).toBeGreaterThan(scattered?.score ?? 0);
  });

  it('词首命中得分高于串中命中', () => {
    const wordStart = fuzzyMatch('ul', 'user_list');
    const inWord = fuzzyMatch('ul', 'xaulxx');
    expect(wordStart?.score ?? 0).toBeGreaterThan(inWord?.score ?? 0);
  });

  it('目标串更短时得分更高（查询更精确）', () => {
    const short = fuzzyMatch('user', 'user');
    const long = fuzzyMatch('user', 'user_profile_backup_table');
    expect(short?.score ?? 0).toBeGreaterThan(long?.score ?? 0);
  });

  it('空目标串对非空查询不命中', () => {
    expect(fuzzyMatch('a', '')).toBeNull();
  });
});

describe('rankByFuzzy', () => {
  const items = [
    { id: '1', name: 'order_detail' },
    { id: '2', name: 'user' },
    { id: '3', name: 'user_list' },
    { id: '4', name: 'payment' }
  ];
  const names = (i: { name: string }): string => i.name;

  it('过滤掉不匹配项', () => {
    const result = rankByFuzzy(items, 'user', names);
    expect(result.map((r) => r.item.id)).toEqual(['2', '3']);
  });

  it('更精确的短名排在前面', () => {
    const result = rankByFuzzy(items, 'user', names);
    expect(result[0]?.item.name).toBe('user');
  });

  it('空查询返回全部且保持输入顺序', () => {
    expect(rankByFuzzy(items, '', names).map((r) => r.item.id)).toEqual(['1', '2', '3', '4']);
  });

  it('同分项保持输入顺序（结果稳定，不随输入跳动）', () => {
    const same = [
      { id: 'a', name: 'list_user' },
      { id: 'b', name: 'list_user' }
    ];
    expect(rankByFuzzy(same, 'list', names).map((r) => r.item.id)).toEqual(['a', 'b']);
  });

  it('无命中返回空列表', () => {
    expect(rankByFuzzy(items, 'zzzz', names)).toEqual([]);
  });

  it('返回的 match 携带高亮位置', () => {
    const result = rankByFuzzy(items, 'us', names);
    const first = result.find((r) => r.item.name === 'user');
    expect(first?.match.positions).toEqual([0, 1]);
  });

  it('不修改输入数组', () => {
    const snapshot = [...items];
    rankByFuzzy(items, 'user', names);
    expect(items).toEqual(snapshot);
  });
});
