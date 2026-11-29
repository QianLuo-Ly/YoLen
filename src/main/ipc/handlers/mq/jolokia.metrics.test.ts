import { describe, expect, it } from 'vitest';
import { formatUptime, uptimeSeconds } from './metrics';
import { unwrapMbeanValue } from './jolokia';

/**
 * Jolokia broker 指标的两个易错点回归：
 * 1. read 返回形态（通配 mbean → {对象名: 属性} 映射）—— 归一失败会让整个面板全「—」；
 * 2. Uptime 单位（毫秒 / 1000）—— 曾按数量级猜，刚重启的 broker 会显示成「6 天」。
 */

const ATTRS = ['ConnectionCount', 'TotalMessageCount', 'Uptime'];

describe('unwrapMbeanValue（Jolokia read 形态归一）', () => {
  it('直接返回属性对象：原样使用', () => {
    const flat = { ConnectionCount: 3, TotalMessageCount: 12, Uptime: 600_000 };
    expect(unwrapMbeanValue(flat, ATTRS)).toBe(flat);
  });

  it('返回 {mbean 名: 属性} 映射：取出属性对象', () => {
    const wrapped = {
      'org.apache.activemq.artemis:broker="amq"': { ConnectionCount: 3, TotalMessageCount: 12 }
    };
    expect(unwrapMbeanValue(wrapped, ATTRS)).toEqual({
      ConnectionCount: 3,
      TotalMessageCount: 12
    });
  });

  it('多 broker：取命中属性最多的一条', () => {
    const multi = {
      'org.apache.activemq.artemis:broker="a"': { Version: '2.44.0' },
      'org.apache.activemq.artemis:broker="b"': { ConnectionCount: 1, Uptime: 1000 }
    };
    expect(unwrapMbeanValue(multi, ATTRS)).toEqual({ ConnectionCount: 1, Uptime: 1000 });
  });

  it('结构不认识：返回 undefined（由调用方继续尝试下一候选）', () => {
    expect(unwrapMbeanValue(undefined, ATTRS)).toBeUndefined();
    expect(unwrapMbeanValue(null, ATTRS)).toBeUndefined();
    expect(unwrapMbeanValue([1, 2, 3], ATTRS)).toBeUndefined();
    expect(unwrapMbeanValue({ unrelated: 'x' }, ATTRS)).toBeUndefined();
  });
});

describe('uptimeSeconds（Uptime 毫秒 → 秒）', () => {
  it('无条件按毫秒换算', () => {
    expect(uptimeSeconds(600_000)).toBe(600);
    // 刚重启（10 分钟）：曾因「>1e6 才算毫秒」的阈值被判成 600000 秒 ≈ 6.9 天
    expect(formatUptime(uptimeSeconds(600_000))).toBe('10 分 0 秒');
    expect(formatUptime(uptimeSeconds(90_000))).toBe('1 分 30 秒');
    expect(formatUptime(uptimeSeconds(2 * 86_400_000))).toBe('2 天 0 小时');
  });

  it('缺值不伪装成 0', () => {
    expect(uptimeSeconds(undefined)).toBeUndefined();
    expect(formatUptime(uptimeSeconds(undefined))).toBe('—');
  });
});
