import { beforeEach, describe, expect, it } from 'vitest';
import {
  activeRunningQuery,
  findRunningQuery,
  registerRunningQuery,
  runningQueries,
  unregisterRunningQuery
} from './queryRegistry';

/**
 * 运行中查询注册表（DB_QUERY 登记 / DB_CANCEL_QUERY 取用）的行为锁定。
 * 抽出为无 electron 依赖的纯模块正是为了这里能直接测。
 */
describe('运行中查询注册表', () => {
  beforeEach(() => {
    runningQueries.clear();
  });

  it('未登记时没有正在执行的查询', () => {
    expect(activeRunningQuery('c1')).toBeUndefined();
  });

  it('登记后该查询成为队首，保留中断回调且初始未取消', () => {
    const cancel = (): void => undefined;
    const entry = registerRunningQuery('c1', cancel);
    expect(activeRunningQuery('c1')).toBe(entry);
    expect(entry.cancel).toBe(cancel);
    expect(entry.cancelled).toBe(false);
  });

  it('不支持中断的类型：登记项没有中断回调', () => {
    expect(registerRunningQuery('c1').cancel).toBeUndefined();
  });

  it('并发登记时队首为最先登记的查询（取消只作用于正在执行的那条）', () => {
    const first = registerRunningQuery('c1');
    const second = registerRunningQuery('c1');
    expect(activeRunningQuery('c1')).toBe(first);

    unregisterRunningQuery('c1', first);
    expect(activeRunningQuery('c1')).toBe(second);
  });

  it('注销非队首条目不影响队首', () => {
    const first = registerRunningQuery('c1');
    const second = registerRunningQuery('c1');
    unregisterRunningQuery('c1', second);
    expect(activeRunningQuery('c1')).toBe(first);
  });

  it('最后一条注销后清理连接条目，注册表不残留', () => {
    const entry = registerRunningQuery('c1');
    unregisterRunningQuery('c1', entry);
    expect(runningQueries.has('c1')).toBe(false);
  });

  it('重复注销同一引用是幂等的', () => {
    const entry = registerRunningQuery('c1');
    unregisterRunningQuery('c1', entry);
    expect(() => unregisterRunningQuery('c1', entry)).not.toThrow();
    expect(runningQueries.has('c1')).toBe(false);
  });

  it('注销未登记连接的条目是安全空操作', () => {
    const orphan = registerRunningQuery('other');
    expect(() => unregisterRunningQuery('none', orphan)).not.toThrow();
    expect(activeRunningQuery('other')).toBe(orphan);
  });

  it('不同连接之间互不影响', () => {
    const a = registerRunningQuery('a');
    const b = registerRunningQuery('b');
    unregisterRunningQuery('a', a);
    expect(activeRunningQuery('a')).toBeUndefined();
    expect(activeRunningQuery('b')).toBe(b);
  });
});

/**
 * 按发起方取消（owner）——同一连接上可能同时跑着不同视图的查询，
 * 精确匹配才能保证「点谁的取消就中断谁」。
 */
describe('按发起方定位待取消的查询', () => {
  beforeEach(() => {
    runningQueries.clear();
  });

  it('带 owner 时精确匹配该发起方的查询', () => {
    registerRunningQuery('c1', undefined, 'console:1');
    const target = registerRunningQuery('c1', undefined, 'table:t1');
    expect(findRunningQuery('c1', 'table:t1')).toBe(target);
  });

  it('owner 不匹配时返回 undefined（查询已结束，而不是去取消别人）', () => {
    registerRunningQuery('c1', undefined, 'console:1');
    expect(findRunningQuery('c1', 'table:t1')).toBeUndefined();
  });

  it('省略 owner 时回退队首', () => {
    const first = registerRunningQuery('c1', undefined, 'console:1');
    registerRunningQuery('c1', undefined, 'table:t1');
    expect(findRunningQuery('c1')).toBe(first);
  });

  it('同一 owner 重复登记时取最新一条', () => {
    registerRunningQuery('c1', undefined, 'console:1');
    const latest = registerRunningQuery('c1', undefined, 'console:1');
    expect(findRunningQuery('c1', 'console:1')).toBe(latest);
  });

  it('队列为空时返回 undefined', () => {
    expect(findRunningQuery('c1', 'console:1')).toBeUndefined();
    expect(findRunningQuery('c1')).toBeUndefined();
  });

  it('未登记的条目不影响其它连接定位', () => {
    const other = registerRunningQuery('c2', undefined, 'console:2');
    expect(findRunningQuery('c1', 'console:2')).toBeUndefined();
    expect(findRunningQuery('c2', 'console:2')).toBe(other);
  });
});
