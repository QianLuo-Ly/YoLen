import type { MqOffsetResetMode, MqPartitionLag } from '@shared/types';
import { messageOf } from '@shared/utils';

/**
 * Kafka 消费组纯函数（位点归一 / lag 计算 / 成员分配解码 / 位点重置目标 / 错误映射）。
 * 与驱动解耦：仅做数据变换，便于单测（AGENTS.md §5.8 纯函数必须补 vitest 单测）。
 */

/**
 * 消费组列表上限。
 * describeGroups 的批量响应会随组数线性增长（含成员与分配），需防单次 IPC 响应过大
 * （AGENTS.md §5.1 管理 API 响应 1MB 上限）。超过上限时截断到前 N 个。
 */
export const MAX_CONSUMER_GROUPS = 500;

/** describeGroups 单次批量调用的组数上限：单请求过大易被 broker 拒绝，分批降低单请求体积 */
export const DESCRIBE_GROUP_BATCH = 100;

/**
 * 归一已提交位点（fetchOffsets 返回的 offset 为字符串）。
 * - `'-1'`（该分区无提交）/ null / undefined / 非数字 / 负数 → null
 * - 合法非负整数（字符串或数字）→ number
 */
export function normalizeOffset(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

/**
 * 单分区堆积量：
 * - 无已提交位点（currentOffset 为 null）→ 视为全部未消费，lag = 末端位点；
 * - 已提交位点大于末端（位点回退 / 日志被保留策略截断等脏数据）→ 钳制为 0，绝不出现负数。
 */
export function computeLag(logEndOffset: number, currentOffset: number | null): number {
  const end = Number.isFinite(logEndOffset) ? Math.max(0, logEndOffset) : 0;
  if (currentOffset === null) return end;
  return Math.max(0, end - currentOffset);
}

/** 分区位点聚合输入（驱动侧组装） */
export interface PartitionLagInput {
  topic: string;
  partition: number;
  currentOffset: number | null;
  logEndOffset: number;
}

/**
 * 聚合分区位点表：逐分区算 lag，按 topic → partition 升序排序（Kafka 返回顺序不保证，排序保证 UI 稳定），
 * 并汇总 totalLag。末端位点缺失（非有限数）按 0 处理。
 */
export function aggregatePartitionLags(input: PartitionLagInput[]): {
  partitions: MqPartitionLag[];
  totalLag: number;
} {
  const partitions = input
    .map((e) => {
      const logEndOffset = Number.isFinite(e.logEndOffset) ? Math.max(0, e.logEndOffset) : 0;
      return {
        topic: e.topic,
        partition: e.partition,
        currentOffset: e.currentOffset,
        logEndOffset,
        lag: computeLag(logEndOffset, e.currentOffset)
      };
    })
    .sort((a, b) => (a.topic === b.topic ? a.partition - b.partition : a.topic < b.topic ? -1 : 1));
  const totalLag = partitions.reduce((sum, p) => sum + p.lag, 0);
  return { partitions, totalLag };
}

// ── 成员分配解码（Kafka ConsumerProtocol MemberAssignment） ──────────────

/** 解码后的成员分区分配条目 */
export interface DecodedAssignment {
  topic: string;
  partition: number;
}

/** 空分配常量（避免每次返回新数组，可安全共享——调用方不应修改） */
const EMPTY_ASSIGNMENT: DecodedAssignment[] = [];

/**
 * 解码 describeGroups 返回的 `memberAssignment` 二进制（ConsumerProtocol MemberAssignment）。
 * 格式（大端）：
 *   int16  version
 *   int32  主题数 N
 *   N × [ int16 主题名长度 + 主题名(utf8) + int32 分区数 M + M × int32 分区号 ]
 *   int32  userData 长度 + userData（无需解析）
 * 组重平衡中 / 空组 / 缓冲损坏时返回空数组且绝不抛出——单个成员解码失败不应让整个组详情失败。
 */
export function decodeMemberAssignment(buffer: unknown): DecodedAssignment[] {
  if (!Buffer.isBuffer(buffer) || buffer.length < 6) return EMPTY_ASSIGNMENT;
  try {
    let offset = 2; // 跳过 version(int16)
    const topicCount = buffer.readInt32BE(offset);
    offset += 4;
    if (topicCount < 0 || topicCount > 100_000) return EMPTY_ASSIGNMENT;
    const result: DecodedAssignment[] = [];
    for (let i = 0; i < topicCount; i++) {
      if (offset + 2 > buffer.length) return result;
      const nameLen = buffer.readInt16BE(offset);
      offset += 2;
      if (nameLen < 0 || offset + nameLen + 4 > buffer.length) return result;
      const topic = buffer.toString('utf8', offset, offset + nameLen);
      offset += nameLen;
      const partitionCount = buffer.readInt32BE(offset);
      offset += 4;
      if (partitionCount < 0 || partitionCount > 100_000) return result;
      for (let p = 0; p < partitionCount; p++) {
        if (offset + 4 > buffer.length) return result;
        result.push({ topic, partition: buffer.readInt32BE(offset) });
        offset += 4;
      }
    }
    return result;
  } catch {
    // 长度字段越界等异常：返回已解析部分（可能为空），不向上抛出
    return EMPTY_ASSIGNMENT;
  }
}

/** 分配条目 → 展示标签（形如 `topic-0`） */
export function assignmentLabels(items: DecodedAssignment[]): string[] {
  return items.map((i) => `${i.topic}-${i.partition}`);
}

/** 成员分配集合 → 去重后的订阅主题列表（升序） */
export function uniqueTopics(items: DecodedAssignment[]): string[] {
  return [...new Set(items.map((i) => i.topic))].sort();
}

// ── 位点重置目标计算 ───────────────────────────────────────────────────

/** 分区日志边界（fetchTopicOffsets 提供，low=最早 / high=末端） */
export interface PartitionBounds {
  partition: number;
  low: number;
  high: number;
}

/**
 * 按重置模式计算各分区目标位点（kafkajs setOffsets 需要的 { partition, offset(string) }）：
 * - earliest → low（分区最早位点）
 * - latest   → high（分区末端位点）
 * - offset   → 传入值钳制到 [low, high]（越界会触发 broker OFFSET_OUT_OF_RANGE，钳制后落到最近合法位点）
 * 单一位点应用于该主题的全部分区——各分区 high 不同，钳制保证都落在合法区间内。
 */
export function computeResetOffsets(
  bounds: PartitionBounds[],
  mode: MqOffsetResetMode,
  offset?: number
): Array<{ partition: number; offset: string }> {
  const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);
  return bounds.map((b) => {
    const lo = Number.isFinite(b.low) ? b.low : 0;
    const hi = Number.isFinite(b.high) ? b.high : 0;
    let target: number;
    if (mode === 'earliest') target = lo;
    else if (mode === 'latest') target = hi;
    else {
      const requested = typeof offset === 'number' && Number.isFinite(offset) ? offset : lo;
      target = clamp(requested, lo, hi);
    }
    return { partition: b.partition, offset: String(target) };
  });
}

// ── 错误映射（§5.7 可操作中文提示） ────────────────────────────────────

/**
 * Kafka 消费组操作错误 → 可操作中文提示；未匹配保留原始信息兜底（比空提示更有排查价值）。
 * 覆盖：组活跃（重置前置条件不满足）、位点越界、主题/组不存在、无权限、超时。
 */
export function friendlyConsumerGroupError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : error === null || error === undefined
        ? ''
        : messageOf(error);
  const msg = raw.toLowerCase();
  if (msg.includes('no running instances') || msg.includes('must have no running')) {
    return '消费组正在运行：请先停止该消费组的所有消费者实例，待其状态变为 Empty 后再重置位点';
  }
  if (msg.includes('offset_out_of_range') || msg.includes('offset out of range')) {
    return '目标位点超出分区范围：该偏移可能已因日志保留策略被清理，或尚未产生';
  }
  if (msg.includes('unknown_topic_or_partition') || msg.includes('unknown topic')) {
    return '主题不存在或无权访问：请确认主题名与账号权限';
  }
  if (msg.includes('group_id_not_found') || msg.includes('group id not found')) {
    return '消费组不存在：请刷新消费组列表后重试';
  }
  if (msg.includes('not authorized') || msg.includes('authorization')) {
    return '无权执行该操作：请确认账号具备该消费组/主题的读写权限';
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return '操作超时：连接可能已断开或集群响应缓慢，请重试或重新连接';
  }
  return raw || '操作失败';
}
