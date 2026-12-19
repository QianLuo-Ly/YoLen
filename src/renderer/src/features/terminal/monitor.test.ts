import { describe, expect, it } from 'vitest';
import {
  cpuUsage,
  netRate,
  niceStep,
  parseCpuSample,
  parseDfList,
  parseLoadavg,
  parseMeminfo,
  parseMonitorOutput,
  parseNetDev,
  parseUptimeSec,
  percentAxis,
  rateAxis,
  sparkLayout,
  tickOffsets,
  type ChartAxis,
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

describe('parseDfList', () => {
  const DF = [
    'Filesystem     1024-blocks     Used Available Capacity Mounted on',
    '/dev/sda1        104857600 52428800  52428800      50% /',
    '/dev/sdb1        209715200 188743680 20971520      90% /data',
    '/dev/sdc1         52428800  5242880  47185920      10% /var',
    'tmpfs              8192000        0   8192000       0% /dev/shm',
    'devtmpfs           4000000        0   4000000       0% /dev',
    '/dev/loop0          129024   129024         0     100% /snap/core/1'
  ].join('\n');

  it('解析真实文件系统：过滤 tmpfs / devtmpfs / loop 镜像', () => {
    expect(parseDfList(DF).map((d) => d.mount)).toEqual(['/', '/data', '/var']);
  });

  it('根分区固定首位，其余按使用率降序（快满的排前面）', () => {
    const disks = parseDfList(DF);
    expect(disks[0].mount).toBe('/');
    expect(disks.slice(1).map((d) => d.pct)).toEqual([90, 10]);
  });

  it('使用率取 df 的 Capacity 列（与终端 df 输出一致，不按 used/total 自算）', () => {
    // used/total = 50%，Capacity 同为 50%；ext4 预留块场景下两者会不同，此时以 Capacity 为准
    expect(parseDfList('/dev/sda1 1000 400 600 47% /')[0].pct).toBe(47);
  });

  it('同一设备 bind mount 多次只保留首个挂载点', () => {
    const disks = parseDfList('/dev/sda1 1000 500 500 50% /\n/dev/sda1 1000 500 500 50% /data');
    expect(disks).toHaveLength(1);
    expect(disks[0].mount).toBe('/');
  });

  it('bind mount 排在根分区之前时，仍保留路径更短的根分区', () => {
    const disks = parseDfList('/dev/sda1 1000 500 500 50% /data\n/dev/sda1 1000 500 500 50% /');
    expect(disks).toHaveLength(1);
    expect(disks[0].mount).toBe('/');
  });

  it('挂载点含空格时整体保留（-P 一行一个文件系统）', () => {
    const disks = parseDfList('/dev/sdd1 1000 200 800 20% /mnt/my disk');
    expect(disks[0].mount).toBe('/mnt/my disk');
  });

  it('表头 / 非法行 / 空输出返回空数组', () => {
    expect(parseDfList('Filesystem 1024-blocks Used Available Capacity Mounted on')).toEqual([]);
    expect(parseDfList('')).toEqual([]);
    expect(parseDfList('garbage')).toEqual([]);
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
    'Filesystem     1024-blocks     Used Available Capacity Mounted on',
    '/dev/sda1        104857600 52428800  52428800      50% /',
    '/dev/sdb1        209715200 188743680 20971520      90% /data',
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
      load1: 0.5,
      load5: 0.4,
      load15: 0.3,
      uptimeSec: 12345,
      netRxRate: null,
      netTxRate: null,
      netRxBytes: 1000,
      netTxBytes: 2000,
      hostname: 'myhost',
      kernel: '6.1.0',
      cpuCores: 8,
      osRelease: 'Ubuntu 22.04.3 LTS',
      arch: 'x86_64'
    });
    // 磁盘：根分区在前，其余按使用率降序
    expect(s!.stats.disks.map((d) => [d.mount, d.pct])).toEqual([
      ['/', 50],
      ['/data', 90]
    ]);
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

describe('sparkLayout（折线图几何：折线横跨整个视口）', () => {
  const axis = percentAxis();

  it('有效采样点少于 2 个返回 null（调用方渲染占位）', () => {
    expect(sparkLayout([], axis)).toBeNull();
    expect(sparkLayout([1], axis)).toBeNull();
    expect(sparkLayout([null, Number.NaN], axis)).toBeNull();
  });

  it('折线自视口左缘起、到右缘止（刻度标签已移出 SVG，不再预留刻度栏）', () => {
    const layout = sparkLayout([10, 20, 30], axis)!;
    const xs = layout.points.map((p) => Number(p.split(',')[0]));
    expect(xs[0]).toBe(0);
    expect(Math.max(...xs)).toBeCloseTo(layout.width);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(layout.gridYs.length).toBe(axis.ticks.length);
  });

  it('刻度线与标签文字都在视口内（顶/底标签不被裁切）', () => {
    const layout = sparkLayout([0, 100], axis)!;
    for (const y of layout.gridYs) {
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(layout.height);
    }
  });

  it('峰值等于轴顶时折线贴顶留白（不画出视口）', () => {
    const layout = sparkLayout([0, 100], axis)!;
    const ys = layout.points.map((p) => Number(p.split(',')[1]));
    expect(Math.min(...ys)).toBeGreaterThan(0);
    expect(Math.max(...ys)).toBeLessThan(layout.height);
  });
});

describe('tickOffsets（HTML 刻度列的纵向定位比例）', () => {
  it('与网格线一一对应、值越大越靠上，且首尾都在视口内', () => {
    const axis = percentAxis();
    const layout = sparkLayout([0, 100], axis)!;
    const ratios = tickOffsets(axis);
    expect(ratios).toHaveLength(layout.gridYs.length);
    ratios.forEach((r, i) => expect(r * layout.height).toBeCloseTo(layout.gridYs[i]));
    // axis.ticks 升序（0 → 100），故比例自顶向下递减
    for (let i = 1; i < ratios.length; i += 1) {
      expect(ratios[i]).toBeLessThan(ratios[i - 1]);
    }
    expect(ratios[0]).toBeCloseTo(114 / 120); // 0% 贴底留白
    expect(ratios[ratios.length - 1]).toBeCloseTo(6 / 120); // 100% 贴顶留白
  });

  it('刻度值超出轴范围时按轴顶/轴底钳制', () => {
    const axis: ChartAxis = {
      max: 100,
      ticks: [
        { value: -50, label: '-50' },
        { value: 150, label: '150' }
      ]
    };
    const [below, above] = tickOffsets(axis);
    expect(below).toBeCloseTo(114 / 120); // 低于轴底 → 贴底留白
    expect(above).toBeCloseTo(6 / 120); // 高于轴顶 → 贴顶留白
  });
});
