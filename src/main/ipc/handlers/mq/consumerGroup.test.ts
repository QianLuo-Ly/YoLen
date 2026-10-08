import { describe, expect, it } from 'vitest';
import {
  aggregatePartitionLags,
  assignmentLabels,
  computeLag,
  computeResetOffsets,
  decodeMemberAssignment,
  friendlyConsumerGroupError,
  normalizeOffset,
  uniqueTopics
} from './consumerGroup';

describe('normalizeOffset（已提交位点归一）', () => {
  it("字符串数字 → number；'-1'（无提交）→ null", () => {
    expect(normalizeOffset('42')).toBe(42);
    expect(normalizeOffset('0')).toBe(0);
    expect(normalizeOffset('-1')).toBeNull();
  });

  it('数字入参：非负保留，负数 → null', () => {
    expect(normalizeOffset(100)).toBe(100);
    expect(normalizeOffset(0)).toBe(0);
    expect(normalizeOffset(-5)).toBeNull();
  });

  it('null / undefined / 非法字符串 / NaN → null', () => {
    expect(normalizeOffset(null)).toBeNull();
    expect(normalizeOffset(undefined)).toBeNull();
    expect(normalizeOffset('abc')).toBeNull();
    expect(normalizeOffset(NaN)).toBeNull();
    expect(normalizeOffset(Infinity)).toBeNull();
  });
});

describe('computeLag（单分区堆积量）', () => {
  it('正常相减：lag = 末端 - 已提交', () => {
    expect(computeLag(100, 30)).toBe(70);
    expect(computeLag(100, 100)).toBe(0);
  });

  it('currentOffset 为 null（无提交）→ 按全部未消费计（lag = 末端）', () => {
    expect(computeLag(100, null)).toBe(100);
    expect(computeLag(0, null)).toBe(0);
  });

  it('已提交位点大于末端（脏数据 / 位点回退）→ 钳制为 0，不产生负数', () => {
    expect(computeLag(100, 150)).toBe(0);
  });

  it('末端位点缺失 / 非法 → 按 0 处理', () => {
    expect(computeLag(NaN, 30)).toBe(0);
    expect(computeLag(Infinity, 30)).toBe(0);
    expect(computeLag(-10, 30)).toBe(0);
  });
});

describe('aggregatePartitionLags（多主题多分区聚合）', () => {
  it('跨主题跨分区：排序稳定 + totalLag 汇总', () => {
    const { partitions, totalLag } = aggregatePartitionLags([
      { topic: 'b', partition: 0, currentOffset: 5, logEndOffset: 10 },
      { topic: 'a', partition: 1, currentOffset: 0, logEndOffset: 3 },
      { topic: 'a', partition: 0, currentOffset: null, logEndOffset: 4 }
    ]);
    // 排序：topic 升序 → partition 升序
    expect(partitions.map((p) => `${p.topic}-${p.partition}`)).toEqual(['a-0', 'a-1', 'b-0']);
    const a0 = partitions[0];
    const a1 = partitions[1];
    const b0 = partitions[2];
    expect(a0.lag).toBe(4); // null 提交 → 全部未消费
    expect(a1.lag).toBe(3);
    expect(b0.lag).toBe(5);
    expect(totalLag).toBe(12);
  });

  it('空输入 → 空表 + totalLag 0', () => {
    const { partitions, totalLag } = aggregatePartitionLags([]);
    expect(partitions).toEqual([]);
    expect(totalLag).toBe(0);
  });

  it('脏数据（提交 > 末端）在聚合中同样钳制为 0', () => {
    const { partitions, totalLag } = aggregatePartitionLags([
      { topic: 't', partition: 0, currentOffset: 999, logEndOffset: 10 }
    ]);
    expect(partitions[0].lag).toBe(0);
    expect(totalLag).toBe(0);
  });

  it('末端位点缺失（NaN）按 0 计入，且 lag 不为负', () => {
    const { partitions } = aggregatePartitionLags([
      { topic: 't', partition: 0, currentOffset: 5, logEndOffset: NaN }
    ]);
    expect(partitions[0].logEndOffset).toBe(0);
    expect(partitions[0].lag).toBe(0);
  });
});

/** 按 ConsumerProtocol MemberAssignment 格式编码测试缓冲（仅供本测试使用） */
function encodeMemberAssignment(
  entries: Array<{ topic: string; partitions: number[] }>,
  version = 0
): Buffer {
  const parts: Buffer[] = [];
  const v = Buffer.alloc(2);
  v.writeInt16BE(version, 0);
  parts.push(v);
  const count = Buffer.alloc(4);
  count.writeInt32BE(entries.length, 0);
  parts.push(count);
  for (const e of entries) {
    const name = Buffer.from(e.topic, 'utf8');
    const nameLen = Buffer.alloc(2);
    nameLen.writeInt16BE(name.length, 0);
    parts.push(nameLen, name);
    const pc = Buffer.alloc(4);
    pc.writeInt32BE(e.partitions.length, 0);
    parts.push(pc);
    for (const p of e.partitions) {
      const pb = Buffer.alloc(4);
      pb.writeInt32BE(p, 0);
      parts.push(pb);
    }
  }
  const userData = Buffer.alloc(4);
  userData.writeInt32BE(0, 0);
  parts.push(userData);
  return Buffer.concat(parts);
}

describe('decodeMemberAssignment（成员分配解码）', () => {
  it('解码多主题多分区', () => {
    const buf = encodeMemberAssignment([
      { topic: 'orders', partitions: [0, 2] },
      { topic: 'payments', partitions: [1] }
    ]);
    expect(decodeMemberAssignment(buf)).toEqual([
      { topic: 'orders', partition: 0 },
      { topic: 'orders', partition: 2 },
      { topic: 'payments', partition: 1 }
    ]);
  });

  it('无分配（主题数 0）→ 空数组', () => {
    expect(decodeMemberAssignment(encodeMemberAssignment([]))).toEqual([]);
  });

  it('空 / 非 Buffer / 过短 → 空数组且不抛错', () => {
    expect(decodeMemberAssignment(null)).toEqual([]);
    expect(decodeMemberAssignment(undefined)).toEqual([]);
    expect(decodeMemberAssignment('not a buffer')).toEqual([]);
    expect(decodeMemberAssignment(Buffer.alloc(0))).toEqual([]);
    expect(decodeMemberAssignment(Buffer.alloc(3))).toEqual([]);
  });

  it('缓冲损坏（长度字段越界）→ 返回已解析部分，不抛错', () => {
    // 声明 1 个主题但主题名长度远超缓冲
    const buf = Buffer.alloc(6);
    buf.writeInt16BE(0, 0); // version
    buf.writeInt32BE(1, 2); // topicCount = 1，但后面没有数据
    expect(decodeMemberAssignment(buf)).toEqual([]);
  });
});

describe('assignmentLabels / uniqueTopics', () => {
  it('标签格式化：topic-partition', () => {
    expect(
      assignmentLabels([
        { topic: 'orders', partition: 0 },
        { topic: 'orders', partition: 2 }
      ])
    ).toEqual(['orders-0', 'orders-2']);
  });

  it('主题去重并升序', () => {
    expect(
      uniqueTopics([
        { topic: 'b', partition: 0 },
        { topic: 'a', partition: 1 },
        { topic: 'b', partition: 1 }
      ])
    ).toEqual(['a', 'b']);
    expect(uniqueTopics([])).toEqual([]);
  });
});

describe('computeResetOffsets（位点重置目标）', () => {
  const bounds = [
    { partition: 0, low: 10, high: 100 },
    { partition: 1, low: 5, high: 50 }
  ];

  it('earliest → 各分区 low', () => {
    expect(computeResetOffsets(bounds, 'earliest')).toEqual([
      { partition: 0, offset: '10' },
      { partition: 1, offset: '5' }
    ]);
  });

  it('latest → 各分区 high', () => {
    expect(computeResetOffsets(bounds, 'latest')).toEqual([
      { partition: 0, offset: '100' },
      { partition: 1, offset: '50' }
    ]);
  });

  it('offset → 传入值，超出分区范围时钳制到 [low, high]', () => {
    // 20 在两个分区都合法
    expect(computeResetOffsets(bounds, 'offset', 20)).toEqual([
      { partition: 0, offset: '20' },
      { partition: 1, offset: '20' }
    ]);
    // 999 超过两分区 high → 各自钳到 high
    expect(computeResetOffsets(bounds, 'offset', 999)).toEqual([
      { partition: 0, offset: '100' },
      { partition: 1, offset: '50' }
    ]);
    // 0 低于两分区 low → 各自钳到 low
    expect(computeResetOffsets(bounds, 'offset', 0)).toEqual([
      { partition: 0, offset: '10' },
      { partition: 1, offset: '5' }
    ]);
  });

  it('offset 缺省（防御）→ 回退各分区 low', () => {
    expect(computeResetOffsets(bounds, 'offset')).toEqual([
      { partition: 0, offset: '10' },
      { partition: 1, offset: '5' }
    ]);
  });

  it('空分区表 → 空结果', () => {
    expect(computeResetOffsets([], 'latest')).toEqual([]);
  });
});

describe('friendlyConsumerGroupError（错误映射）', () => {
  it('消费组活跃 → 提示先停止消费者', () => {
    const e = new Error('The consumer group must have no running instances, current state: Stable');
    expect(friendlyConsumerGroupError(e)).toContain('消费组正在运行');
  });

  it('位点越界 / 主题不存在 / 组不存在 / 无权限 分别映射', () => {
    expect(friendlyConsumerGroupError(new Error('OFFSET_OUT_OF_RANGE'))).toContain('超出分区范围');
    expect(friendlyConsumerGroupError(new Error('UNKNOWN_TOPIC_OR_PARTITION'))).toContain(
      '主题不存在'
    );
    expect(friendlyConsumerGroupError(new Error('GROUP_ID_NOT_FOUND'))).toContain('消费组不存在');
    expect(friendlyConsumerGroupError(new Error('GroupAuthorizationFailed'))).toContain('无权');
  });

  it('超时类错误映射为操作超时提示', () => {
    expect(friendlyConsumerGroupError(new Error('Request timed out'))).toContain('操作超时');
  });

  it('未匹配 → 保留原始信息兜底', () => {
    expect(friendlyConsumerGroupError(new Error('some weird failure'))).toBe('some weird failure');
    // 非 Error：取字符串
    expect(friendlyConsumerGroupError('raw string')).toBe('raw string');
    expect(friendlyConsumerGroupError(null)).toBe('操作失败');
  });
});
