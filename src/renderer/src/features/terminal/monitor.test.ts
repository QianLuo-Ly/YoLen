import { describe, expect, it } from 'vitest';
import {
  cpuUsage,
  netRate,
  niceStep,
  parseCpuSample,
  parseDfKb,
  parseLoadavg,
  parseMeminfo,
  parseMonitorOutput,
  parseNetDev,
  parseUptimeSec,
  percentAxis,
  rateAxis,
  sparkLayout,
  type CpuSample,
  type NetworkSample
} from './monitor';

describe('parseCpuSample', () => {
  it('解析 /proc/stat 首行（idle 含 iowait）', () => {
    const s = parseCpuSample('cpu  100 0 50 800 10 0 0 0');
    expect(s).toEqual({ total: 960, idle: 810 });
  });
  it('格式非法 / 非 cpu 行返回 null', () => {
    expect(parseCpuSample('garbage')).toBeNull();
    expect(parseCpuSample('cpu0 1 2 3')).toBeNull();
    expect(parseCpuSample('cpu 1 2 x 4')).toBeNull();
  });
});

describe('cpuUsage', () => {
  it('计算两次采样差值的使用率', () => {
    const prev: CpuSample = { total: 1000, idle: 800 };
    const cur: CpuSample = { total: 2000, idle: 1300 };
    expect(cpuUsage(prev, cur)).toBeCloseTo(50);
  });
  it('无效差值返回 null', () => {
    expect(cpuUsage({ total: 100, idle: 10 }, { total: 100, idle: 20 })).toBeNull();
    expect(cpuUsage({ total: 100, idle: 10 }, { total: 90, idle: 5 })).toBeNull();
  });
});

describe('parseMeminfo', () => {
  it('解析 MemTotal / MemAvailable 为 MB', () => {
    expect(parseMeminfo('MemTotal:       16384000 kB\nMemAvailable:  4096000 kB')).toEqual({
      totalMb: 16000,
      availableMb: 4000
    });
  });
  it('缺任一字段返回 null', () => {
    expect(parseMeminfo('MemTotal: 1024000 kB')).toBeNull();
  });
});

describe('parseDfKb', () => {
  it('解析根分区行', () => {
    expect(parseDfKb('/dev/sda1 104857600 52428800 52428800 50% /')).toEqual({
      totalKb: 104857600,
      usedKb: 52428800
    });
  });
  it('格式非法返回 null', () => {
    expect(parseDfKb('short')).toBeNull();
  });
});

describe('parseLoadavg', () => {
  it('解析 1/5/15 分钟负载', () => {
    expect(parseLoadavg('0.50 0.40 0.30 1/234 1234')).toEqual({
      load1: 0.5,
      load5: 0.4,
      load15: 0.3
    });
  });
  it('字段不足返回 null', () => {
    expect(parseLoadavg('0.5')).toBeNull();
  });
});

describe('parseUptimeSec', () => {
  it('解析首个字段（秒）', () => {
    expect(parseUptimeSec('12345.67 890.12')).toBe(12345);
    expect(parseUptimeSec('abc')).toBeNull();
  });
});

describe('parseNetDev', () => {
  const SAMPLE = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0',
    '       lo: 9999 1 0 0 0 0 0 0 9999 1 0 0 0 0 0 0'
  ].join('\n');
  it('累加非回环接口字节（排除 lo）', () => {
    expect(parseNetDev(SAMPLE)).toEqual({ rxBytes: 1000, txBytes: 2000 });
  });
  it('全 0 或无有效行返回 null', () => {
    expect(parseNetDev('')).toBeNull();
  });
});

describe('netRate', () => {
  it('差值 / 间隔 = 速率', () => {
    const prev: NetworkSample = { rxBytes: 1000, txBytes: 2000 };
    const cur: NetworkSample = { rxBytes: 2000, txBytes: 4000 };
    expect(netRate(prev, cur, 1)).toEqual({ rxRate: 1000, txRate: 2000 });
  });
  it('间隔非法 / 回退返回 null', () => {
    expect(netRate({ rxBytes: 0, txBytes: 0 }, { rxBytes: 100, txBytes: 100 }, 0)).toEqual({
      rxRate: null,
      txRate: null
    });
    expect(netRate({ rxBytes: 100, txBytes: 100 }, { rxBytes: 50, txBytes: 50 }, 1)).toEqual({
      rxRate: null,
      txRate: null
    });
  });
});

describe('parseMonitorOutput', () => {
  const RAW = [
    '--cpu--',
    'cpu  100 0 50 800 10 0 0 0',
    '--mem--',
    'MemTotal:       16384000 kB',
    'MemAvailable:    4096000 kB',
    '--df--',
    '/dev/sda1 104857600 52428800 52428800 50% /',
    '--load--',
    '0.50 0.40 0.30 1/234 1234',
    '--uptime--',
    '12345.67',
    '--net--',
    '    eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0',
    '--hostname--',
    'myhost',
    '--kernel--',
    '6.1.0',
    '--cores--',
    '8',
    '--os--',
    'Ubuntu 22.04.3 LTS',
    '--arch--',
    'x86_64',
    '--done--'
  ].join('\n');

  it('首轮采样：差分类指标为 null，其余填充', () => {
    const s = parseMonitorOutput(RAW, null, null, 2);
    expect(s).not.toBeNull();
    expect(s!.stats).toMatchObject({
      cpuPct: null,
      memUsedMb: 12000,
      memTotalMb: 16000,
      diskUsedKb: 52428800,
      diskTotalKb: 104857600,
      load1: 0.5,
      load5: 0.4,
      load15: 0.3,
      uptimeSec: 12345,
      netRxRate: null,
      netTxRate: null,
      hostname: 'myhost',
      kernel: '6.1.0',
      cpuCores: 8,
      osRelease: 'Ubuntu 22.04.3 LTS',
      arch: 'x86_64'
    });
  });

  it('二次采样：CPU 与网络速率计算正确', () => {
    const prevCpu: CpuSample = { total: 960, idle: 810 };
    const prevNet: NetworkSample = { rxBytes: 1000, txBytes: 2000 };
    // 二次采样：total 1960 / idle 1410 → dTotal 1000 / dIdle 600 → 使用率 40%
    const second = RAW.replace(
      'cpu  100 0 50 800 10 0 0 0',
      'cpu  100 0 50 1400 10 200 100 100'
    ).replace(
      '    eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0',
      '    eth0: 2000 10 0 0 0 0 0 0 4000 20 0 0 0 0 0 0'
    );
    const s = parseMonitorOutput(second, prevCpu, prevNet, 1);
    expect(s!.stats.cpuPct).toBeCloseTo(40);
    expect(s!.stats.netRxRate).toBe(1000);
    expect(s!.stats.netTxRate).toBe(2000);
  });

  it('无可解析数据返回 null', () => {
    expect(parseMonitorOutput('--done--', null, null, 2)).toBeNull();
  });
});

describe('折线图纵轴（percentAxis / rateAxis / niceStep）', () => {
  it('percentAxis：固定 0-100%，刻度为 0/25/50/75/100（不会塌缩成同一标签）', () => {
    const axis = percentAxis();
    expect(axis.max).toBe(100);
    expect(axis.ticks.map((t) => t.label)).toEqual(['0%', '25%', '50%', '75%', '100%']);
  });

  it('niceStep：取 1/2/5 × 10^n 中不小于 raw 的最小值', () => {
    expect(niceStep(0.2)).toBe(0.2);
    expect(niceStep(0.25)).toBe(0.5);
    expect(niceStep(2.4)).toBe(5);
    expect(niceStep(60)).toBe(100);
    // 非正 / 非法输入兜底
    expect(niceStep(0)).toBe(1);
    expect(niceStep(Number.NaN)).toBe(1);
  });

  it('rateAxis：空闲（峰值 0）也不出现 B/s 级刻度，最低 1 KB/s', () => {
    const axis = rateAxis(0);
    expect(axis.max).toBe(1024);
    expect(axis.ticks[0]).toEqual({ value: 0, label: '0 KB/s' });
    // 全轴统一 KB/s 单位（无 "N B/s" 这类字节级刻度）
    expect(axis.ticks.every((t) => t.label.endsWith('KB/s'))).toBe(true);
  });

  it('rateAxis：KB/s 量级刻度取整为好看值（全轴同一单位）', () => {
    const axis = rateAxis(300 * 1024);
    expect(axis.max).toBe(300 * 1024);
    expect(axis.ticks.map((t) => t.label)).toEqual(['0 KB/s', '100 KB/s', '200 KB/s', '300 KB/s']);
  });

  it('rateAxis：MB/s 量级自动换单位，标签不带多余小数', () => {
    const axis = rateAxis(12 * 1024 * 1024);
    expect(axis.max).toBe(15 * 1024 * 1024);
    expect(axis.ticks.map((t) => t.label)).toEqual(['0 MB/s', '5 MB/s', '10 MB/s', '15 MB/s']);
  });

  it('rateAxis：轴顶不低于峰值（曲线不越出视口）', () => {
    for (const peak of [1, 999, 1024, 5000, 300 * 1024, 12 * 1024 * 1024, 3 * 1024 ** 3]) {
      expect(rateAxis(peak).max).toBeGreaterThanOrEqual(peak);
    }
  });
});

describe('sparkLayout（折线图几何：刻度栏与绘图区分离）', () => {
  const axis = percentAxis();

  it('有效采样点少于 2 个返回 null（调用方渲染占位）', () => {
    expect(sparkLayout([], axis)).toBeNull();
    expect(sparkLayout([1], axis)).toBeNull();
    expect(sparkLayout([null, Number.NaN], axis)).toBeNull();
  });

  it('刻度标签在刻度栏内水平居中', () => {
    for (const data of [[1, 2, 3], [0, 100], Array.from({ length: 90 }, (_, i) => i % 100)]) {
      const layout = sparkLayout(data, axis)!;
      expect(layout.labelCenter).toBe(layout.plotLeft / 2);
    }
  });

  it('最宽标签居中后仍不伸入绘图区（折线不可能压住标签）', () => {
    const layout = sparkLayout([1, 2, 3], axis)!;
    // 最长刻度文本 "1000 MB/s"（9 字符），mono 9px 字符宽约 0.6em
    const halfWidth = (9 * 9 * 0.6) / 2;
    expect(layout.labelCenter + halfWidth).toBeLessThanOrEqual(layout.plotLeft - 5);
    expect(layout.labelCenter - halfWidth).toBeGreaterThanOrEqual(0);
  });

  it('折线与网格线只在绘图区内（x 自绘图区左缘起、不越右边界）', () => {
    const layout = sparkLayout([10, 20, 30], axis)!;
    const xs = layout.points.map((p) => Number(p.split(',')[0]));
    expect(xs[0]).toBe(layout.plotLeft);
    expect(Math.max(...xs)).toBeCloseTo(layout.plotRight);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(layout.plotLeft);
    expect(layout.gridYs.length).toBe(axis.ticks.length);
  });

  it('刻度线与标签文字都在视口内（顶/底标签不被裁切）', () => {
    const layout = sparkLayout([0, 100], axis)!;
    for (const y of layout.gridYs) {
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(layout.height);
      // 字号 9 的标签：基线 y+3 的降部与升部均不出视口
      expect(y + 3).toBeLessThanOrEqual(layout.height);
      expect(y - 6).toBeGreaterThanOrEqual(0);
    }
  });

  it('峰值等于轴顶时折线贴顶留白（不画出视口）', () => {
    const layout = sparkLayout([0, 100], axis)!;
    const ys = layout.points.map((p) => Number(p.split(',')[1]));
    expect(Math.min(...ys)).toBeGreaterThan(0);
    expect(Math.max(...ys)).toBeLessThan(layout.height);
  });
});
