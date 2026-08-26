import { describe, expect, it } from 'vitest';
import { decodeIdPart, encodeIdPart, parseTableTab } from './types';

describe('树节点 id 编解码（encodeIdPart / decodeIdPart）', () => {
  it('round-trip：| % 中文 emoji 空格 引号 反斜杠不丢信息', () => {
    for (const name of ['users', 'a|b', '50%', '中文表', '表🚀', 'a b', "o'brien", 'a\\b', '']) {
      expect(decodeIdPart(encodeIdPart(name))).toBe(name);
    }
  });
  it('decodeIdPart 容错：非法 % 序列与未编码的旧缓存原样返回', () => {
    expect(decodeIdPart('%zz')).toBe('%zz');
    expect(decodeIdPart('50%')).toBe('50%');
  });
});

describe('parseTableTab（表节点 id → 标签参数）', () => {
  it('解析 table|connId|database|schema|table（各段已编码）', () => {
    const id = `table|c1|${encodeIdPart('db|1')}|${encodeIdPart('s c')}|${encodeIdPart('t|x')}`;
    expect(parseTableTab(id)).toEqual({
      connId: 'c1',
      database: 'db|1',
      schema: 's c',
      table: 't|x'
    });
  });
  it('schema 段缺省为空串（MySQL 平铺表）', () => {
    expect(parseTableTab('table|c1|db||t')).toEqual({
      connId: 'c1',
      database: 'db',
      schema: '',
      table: 't'
    });
  });
  it('缺必要字段返回 null', () => {
    expect(parseTableTab('table|c1')).toBeNull();
    expect(parseTableTab('')).toBeNull();
  });
});
