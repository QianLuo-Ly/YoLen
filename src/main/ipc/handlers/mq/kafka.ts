import type * as Kafkajs from 'kafkajs';
import {
  normalizeKafkaSaslMechanism,
  type KafkaSaslMechanism,
  type MqConnectionConfig,
  type MqConsumerGroup,
  type MqConsumerGroupDetail,
  type MqConsumerGroupMember,
  type MqMessage
} from '@shared/types';
import { detectJsonFormat } from '@shared/utils';
import { resolveTlsOptions } from '../../security/tls';
import {
  aggregatePartitionLags,
  assignmentLabels,
  computeResetOffsets,
  decodeMemberAssignment,
  DESCRIBE_GROUP_BATCH,
  normalizeOffset,
  uniqueTopics
} from './consumerGroup';
import { checkKafkaTopicName } from './validate';
import { formatCount, metric } from './metrics';
import {
  createTailByteBudget,
  loadMqDriver,
  resolveSecret,
  safeString,
  TAIL_QUIET_WINDOW_MS,
  TAIL_TIMEOUT_MS,
  type MqDriver
} from './util';

// ── Kafka（kafkajs） ─────────────────────────────────────────────────

/**
 * 主题名校验：复用 IPC 参数校验层的同一份规则（validate.ts），避免驱动层与入口层规则漂移。
 * 非法名直接拒绝（防误操作与注入）。
 */
function validateKafkaTopic(name: string): string | null {
  return checkKafkaTopicName(name);
}

/**
 * 分批调用 describeGroups：kafkajs 内部会按 group coordinator 归组并行发送，但一次请求携带过多
 * 组 id 仍可能超出 broker 请求体积限制。按 DESCRIBE_GROUP_BATCH 分批，在批量（不逐组串行）的
 * 前提下降低单请求体积。
 */
async function describeGroupsBatched(
  admin: Kafkajs.Admin,
  groupIds: string[]
): Promise<Kafkajs.GroupDescription[]> {
  const out: Kafkajs.GroupDescription[] = [];
  for (let i = 0; i < groupIds.length; i += DESCRIBE_GROUP_BATCH) {
    const { groups } = await admin.describeGroups(groupIds.slice(i, i + DESCRIBE_GROUP_BATCH));
    out.push(...groups);
  }
  return out;
}

/**
 * 构造 kafkajs 的 SASL 选项。
 * 必须逐个分支构造并返回**联合类型**：kafkajs 的 SASLOptions 是区分联合，
 * mechanism 得是具体字面量；把 mechanism 写成 `A | B | C` 的单一对象会被判定为
 * 不匹配任何单个成员（`Type '"plain"' is not assignable to '"scram-sha-512"'`）。
 */
type KafkajsSaslOptions =
  | { mechanism: 'plain'; username: string; password: string }
  | { mechanism: 'scram-sha-256'; username: string; password: string }
  | { mechanism: 'scram-sha-512'; username: string; password: string };

function buildSaslOptions(
  mechanism: KafkaSaslMechanism,
  username: string,
  password: string
): KafkajsSaslOptions {
  switch (mechanism) {
    case 'scram-sha-256':
      return { mechanism: 'scram-sha-256', username, password };
    case 'scram-sha-512':
      return { mechanism: 'scram-sha-512', username, password };
    default:
      return { mechanism: 'plain', username, password };
  }
}

/**
 * 消费组加入预算：broker 的 group.initial.rebalance.delay.ms（默认 3000ms）使新组首次加入
 * 必等 ~3s（实测 3.03~3.15s），加上消息等待窗口 TAIL_TIMEOUT_MS(3s) 与断开收尾，必须小于
 * withMqTimeout 的 10s 兜底，否则外层超时先触发。
 */
const KAFKA_JOIN_TIMEOUT_MS = 6_000;

/** 分区末端偏移（admin.fetchTopicOffsets 返回，offset/high 为日志末端、low 为日志起点） */
interface KafkaPartitionOffsets {
  partition: number;
  end: number;
  start: number;
}

/**
 * 计算「读取最近 count 条消息」时各分区应 seek 到的偏移：
 * - 主题为空 → 空数组（消费端停在末端等待新消息）
 * - 消息总数 ≤ count → 从各分区起点读全部
 * - 否则按各分区消息量比例分配 count，零头从剩余容量最大的分区补齐
 */
function buildTailSeekOffsets(
  offsets: Array<{ partition: number; offset: string; low: string }>,
  count: number
): Array<{ partition: number; seek: number }> {
  const parts: KafkaPartitionOffsets[] = offsets
    .map((o) => {
      const end = Number(o.offset);
      const start = Number(o.low);
      return {
        partition: o.partition,
        // Number 解析失败（异常 offset 字符串）按 0 处理，安全兜底
        end: Number.isFinite(end) ? end : 0,
        start: Number.isFinite(start) ? start : 0
      };
    })
    .filter((p) => p.end > p.start);
  const total = parts.reduce((sum, p) => sum + (p.end - p.start), 0);
  if (total <= 0) return [];
  if (total <= count) {
    return parts.map((p) => ({ partition: p.partition, seek: p.start }));
  }
  const shares = parts.map((p) =>
    Math.min(p.end - p.start, Math.floor(((p.end - p.start) / total) * count))
  );
  // 零头补齐：按剩余容量（分区大小 - 已分配）从大到小逐区 +1
  let remaining = count - shares.reduce((a, b) => a + b, 0);
  const order = parts
    .map((_, i) => i)
    .sort(
      (a, b) =>
        parts[b].end - parts[b].start - shares[b] - (parts[a].end - parts[a].start - shares[a])
    );
  for (const i of order) {
    if (remaining <= 0) break;
    if (shares[i] < parts[i].end - parts[i].start) {
      shares[i]++;
      remaining--;
    }
  }
  return parts.map((p, i) => ({ partition: p.partition, seek: p.end - shares[i] }));
}

/** admin 握手超时：kafkajs 的 retry 在 broker 慢启动时会拖很久（外层 10s 兜底前就该收手） */
const ADMIN_CONNECT_TIMEOUT_MS = 8_000;

/** 带清理的本地超时（与外层 withMqTimeout 的区别：这里超时后由调用方真正断开底层） */
async function withLocalTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 一次性 admin 连接：connect 与业务同处 try/finally，连接阶段失败也会 disconnect。
 * kafkajs 的 connect 是惰性的且可能已在后台建 socket，放在 try 外会留下无人关闭的连接。
 */
async function withAdmin<T>(
  kafka: Kafkajs.Kafka,
  run: (admin: Kafkajs.Admin) => Promise<T>
): Promise<T> {
  const admin = kafka.admin();
  try {
    await admin.connect();
    return await run(admin);
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}

export async function connectKafka(cfg: MqConnectionConfig): Promise<MqDriver> {
  const { Kafka, logLevel } = loadMqDriver('kafka') as typeof Kafkajs;
  // TLS 校验策略与证书链统一解析（含自定义 CA / 客户端证书，PEM 在主进程内解密）：
  // 未做任何 TLS 配置时沿用历史行为「启用即放行自签名」，配置 CA 后自动转为严格校验
  const tls = resolveTlsOptions(cfg, cfg.ssl);
  const kafka = new Kafka({
    clientId: 'yolen',
    brokers: [`${cfg.host}:${cfg.port}`],
    // 启用 TLS：broker 监听 SSL/SASL_SSL 端口时勾选（如 9093/9094）；本地开发未启用 TLS 时勿勾选
    ssl: tls
      ? {
          rejectUnauthorized: tls.rejectUnauthorized,
          ...(tls.ca ? { ca: tls.ca } : {}),
          ...(tls.cert ? { cert: tls.cert } : {}),
          ...(tls.key ? { key: tls.key } : {})
        }
      : false,
    // 用户名填写时启用 SASL 认证（密码支持 enc: 密文，主进程内解密）；
    // 机制默认 plain，企业集群普遍禁用 PLAIN，可选 SCRAM-SHA-256/512
    ...(cfg.user
      ? {
          sasl: buildSaslOptions(
            normalizeKafkaSaslMechanism(cfg.saslMechanism),
            cfg.user,
            resolveSecret(cfg.password || '')
          )
        }
      : {}),
    // 压低 kafkajs 默认 INFO 日志（心跳/fetch 噪音大），仅保留错误
    logLevel: logLevel.ERROR
  });
  // 轻量校验：admin 握手（ApiVersions）成功即视为连通（与 RabbitMQ/ActiveMQ 的连接测试
  // 同为协议层握手，不做列表/权限探测，避免 ACL 受限账号被误判为连接失败）。
  // 注意：kafkajs 的连接是惰性的且按操作创建（admin/consumer/producer 均为独立短连接），
  // 无常驻 socket 可监控断线——连接池中的 Kafka 条目是「配置 + 客户端实例」，
  // broker 宕机时由后续操作报错反馈（与 RabbitMQ/ActiveMQ 的长连接断线推送机制不同）。
  const admin = kafka.admin();
  try {
    await withLocalTimeout(admin.connect(), ADMIN_CONNECT_TIMEOUT_MS, 'Kafka 管理连接超时');
  } catch (error) {
    // 超时/失败时 connect 可能仍在后台重试：主动断一次。否则外层 withMqTimeout 已经
    // 给用户报失败，迟到的 admin 仍会连上并长期占着一组 socket（无人再 disconnect）。
    void Promise.resolve(admin.disconnect()).catch(() => undefined);
    throw error;
  }
  await admin.disconnect();

  const driver: MqDriver = {
    async close() {
      // 无长连接，无需显式关闭
    },
    async listDestinations() {
      return withAdmin(kafka, async (a) => {
        const topics = await a.listTopics();
        return { destinations: topics.map((t) => ({ name: t, type: 'topic' as const })) };
      });
    },
    async tail(topic, count) {
      return (await driver.tailWithLimit?.(topic, count))?.messages ?? [];
    },
    async tailWithLimit(topic, count) {
      const nameErr = validateKafkaTopic(topic);
      if (nameErr) throw new Error(nameErr);
      // 1) 取各分区末端偏移（同时校验主题存在）：
      //    tail 语义 = 读取主题中最近的 count 条（而非只等新消息——新消费组 + fromBeginning:false
      //    只会读到订阅之后的新消息，已存在的消息永远拉不到，必须 seek 回末端之前）
      const seeks = await withAdmin(kafka, async (admin) => {
        try {
          const offsets = await admin.fetchTopicOffsets(topic);
          return buildTailSeekOffsets(offsets, count);
        } catch (error) {
          const errText = safeString(error) ?? '';
          if (/UNKNOWN_TOPIC_OR_PARTITION/.test(errText)) {
            throw new Error(`主题不存在或无权访问：${topic}`, { cause: error });
          }
          throw error;
        }
      });

      // 2) 临时消费组（随机 groupId，用完即弃，不污染业务消费位点）
      const groupId = `yolen-tail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const consumer = kafka.consumer({
        groupId,
        sessionTimeout: 10_000,
        heartbeatInterval: 3_000,
        // 缩短单次 fetch 等待：seek 后消息尽快开始投递
        maxWaitTimeInMs: 1_000,
        // 关闭崩溃重启循环：broker 的 initial-rebalance 延迟使新组加入需 ~3s，
        // 崩溃重启会叠加延迟导致外层超时；加入失败直接报错，让用户明确感知而非静默返回空
        retry: { retries: 2, restartOnFailure: async () => false }
      });
      const messages: MqMessage[] = [];
      const budget = createTailByteBudget();
      /** 组加入完成标志：消息等待窗口必须等加入后再启动，否则会撞上 ~3s 的加入延迟而超时返回空 */
      let joined = false;
      /** 组加入前崩溃（CRASH 事件）记录的错误 */
      let crashError: Error | null = null;
      /** 组加入回调中 seek 失败时记录，run() 返回后统一抛错（事件监听器内异常被 kafkajs 吞掉） */
      let seekError: Error | null = null;

      try {
        return await new Promise<{ messages: MqMessage[]; truncated: boolean }>(
          (resolve, reject) => {
            // 统一结算：收满 / 静默窗口 / 消息超时 / 加入超时 / 运行异常 互斥，任何分支都清理定时器
            let settled = false;
            let quietTimer: NodeJS.Timeout | null = null;
            let msgTimer: NodeJS.Timeout | null = null;
            let joinTimer: NodeJS.Timeout | null = null;
            const finish = (done: () => void): void => {
              if (settled) return;
              settled = true;
              if (quietTimer) clearTimeout(quietTimer);
              if (msgTimer) clearTimeout(msgTimer);
              if (joinTimer) clearTimeout(joinTimer);
              done();
            };
            const done = (): void => resolve({ messages, truncated: budget.truncated });
            // 静默窗口：消息少于 count 时，收到最后一条后窗口内无新消息即返回，
            // 避免「主题只有几条消息却干等满 TAIL_TIMEOUT_MS」
            const armQuiet = (): void => {
              if (quietTimer) clearTimeout(quietTimer);
              quietTimer = setTimeout(() => finish(done), TAIL_QUIET_WINDOW_MS);
            };
            // 组加入完成（订阅用 fromBeginning:false，起点=末端，不会先读到旧消息）：
            // GROUP_JOIN 在分区分配完成后同步触发，此时 seek 会在下一次 fetch 前生效；
            // 加入后才启动消息等待窗口（TAIL_TIMEOUT_MS）
            consumer.on(consumer.events.GROUP_JOIN, () => {
              if (settled) return;
              joined = true;
              if (joinTimer) clearTimeout(joinTimer);
              try {
                for (const s of seeks) {
                  consumer.seek({ topic, partition: s.partition, offset: String(s.seek) });
                }
              } catch (error) {
                seekError =
                  error instanceof Error ? error : new Error(safeString(error) ?? 'seek 失败');
              }
              msgTimer = setTimeout(() => finish(done), TAIL_TIMEOUT_MS);
            });
            consumer.on(consumer.events.CRASH, (e) => {
              const err = e.payload?.error;
              crashError = err instanceof Error ? err : new Error(safeString(err) ?? '消费组异常');
              // 必须在这里主动结算：CRASH 表示消费循环已停，eachMessage 再也不会被调用，
              // 光记 crashError 只会让定时器到期时把「消费中断」当成「队列就这些消息」静默返回。
              finish(() => reject(new Error(`消费组异常：${crashError?.message ?? '未知原因'}`)));
            });
            void (async () => {
              try {
                await consumer.connect();
                await consumer.subscribe({ topic, fromBeginning: false });
                await consumer.run({
                  // 预览语义：不提交消费位点（随机临时消费组，提交也无意义，且避免污染）
                  autoCommit: false,
                  eachMessage: async ({ message, partition }) => {
                    if (settled) return;
                    // 消费中途崩溃（CRASH）：run() 早已返回，此处是唯一还能感知崩溃的时机——
                    // 立即终止并报错，避免按定时器静默返回部分消息误导用户
                    if (crashError) {
                      finish(() =>
                        reject(new Error(`消费组异常：${crashError?.message ?? '未知原因'}`))
                      );
                      return;
                    }
                    const body = (message.value ?? Buffer.alloc(0)).toString('utf8');
                    const headers: Record<string, string> = {};
                    if (message.headers) {
                      for (const [k, v] of Object.entries(message.headers)) {
                        if (v === null || v === undefined) continue;
                        // header 值可为 Buffer/string/数组，统一转字符串展示
                        headers[k] = Array.isArray(v)
                          ? v.map((x) => String(x)).join(',')
                          : String(v);
                      }
                    }
                    const item: MqMessage = {
                      // 分区:偏移 作为稳定的消息 id（Kafka 消息无全局 id）
                      id: `${partition}:${message.offset}`,
                      key: message.key ? message.key.toString('utf8') : undefined,
                      body,
                      format: detectJsonFormat(body),
                      timestamp: message.timestamp ? Number(message.timestamp) : undefined,
                      headers: Object.keys(headers).length > 0 ? headers : undefined
                    };
                    // 累计字节超上限：立即结束拉取并如实上报截断，避免 500 条大消息撑爆内存
                    if (!budget.push(item)) {
                      finish(done);
                      return;
                    }
                    messages.push(item);
                    if (messages.length >= count) {
                      finish(done);
                    } else {
                      armQuiet();
                    }
                  }
                });
                // run() 在组加入后（或加入失败崩溃后）返回：加入阶段的异常统一在此抛出
                if (crashError) throw crashError;
                if (!joined) throw new Error('消费组加入失败');
                if (seekError) throw seekError;
              } catch (error) {
                finish(() =>
                  reject(
                    error instanceof Error ? error : new Error(safeString(error) ?? '拉取失败')
                  )
                );
              }
            })();
            // 加入预算兜底：组加入在预算内未完成（如 broker 无响应）则报错，避免无限等待
            joinTimer = setTimeout(() => {
              if (!joined) finish(() => reject(new Error('消费组加入超时：连接可能已断开')));
            }, KAFKA_JOIN_TIMEOUT_MS);
          }
        );
      } finally {
        // 断开临时消费组：清理网络连接与心跳定时器，避免泄漏
        try {
          await consumer.disconnect();
        } catch (error) {
          console.error(`[mq:kafka] tail 断开失败（${topic}）：${safeString(error) ?? '未知原因'}`);
        }
      }
    },
    async publish(topic, body, headers, key) {
      const nameErr = validateKafkaTopic(topic);
      if (nameErr) throw new Error(nameErr);
      const producer = kafka.producer();
      try {
        await producer.connect();
        // 头值统一转字符串：kafkajs IHeaders 要求 string/Buffer，防非法类型在序列化时崩溃
        const safeHeaders: Record<string, string> = {};
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            if (v === null || v === undefined) continue;
            safeHeaders[k] = String(v);
          }
        }
        await producer.send({
          topic,
          // key 缺省为 null（分区器按 round-robin 分发）；value 为消息体
          messages: [
            {
              key: key || null,
              value: body,
              headers: Object.keys(safeHeaders).length > 0 ? safeHeaders : undefined
            }
          ]
        });
      } finally {
        await producer.disconnect().catch(() => undefined);
      }
    },
    /** 创建主题（Kafka topic = 消息队列的「目的地」），分区/副本数可配，钳制到安全范围 */
    async createQueue(name, opts) {
      const nameErr = validateKafkaTopic(name);
      if (nameErr) throw new Error(nameErr);
      await withAdmin(kafka, async (a) => {
        const numPartitions = Math.min(Math.max(Math.floor(opts?.numPartitions ?? 1), 1), 500);
        const replicationFactor = Math.min(
          Math.max(Math.floor(opts?.replicationFactor ?? 1), 1),
          500
        );
        await a.createTopics({ topics: [{ topic: name, numPartitions, replicationFactor }] });
      });
    },
    /** 删除主题（不可恢复，主题内全部消息随分区删除） */
    async deleteQueue(name) {
      const nameErr = validateKafkaTopic(name);
      if (nameErr) throw new Error(nameErr);
      await withAdmin(kafka, (a) => a.deleteTopics({ topics: [name] }));
    },
    /**
     * 列出消费组：listGroups 取全部组 id，再分批 describeGroups 补齐状态 / 协议 / 成员数 / 订阅主题。
     * 超过 max 截断到前 max 个（防单次响应过大，见 consumerGroup.MAX_CONSUMER_GROUPS）。
     * 订阅主题由成员分配解码得出（Empty 组无成员 → 主题为空，属正常）。
     */
    async listConsumerGroups(max) {
      return withAdmin(kafka, async (a) => {
        const { groups } = await a.listGroups();
        const overviews = new Map(groups.map((g) => [g.groupId, g]));
        const limit = Math.max(max, 0);
        const ids = groups.slice(0, limit).map((g) => g.groupId);
        // 截断如实上报：被截掉的部分 UI 必须能提示用户，否则会把它当成消费组全集
        const truncated = groups.length > limit;
        if (ids.length === 0) return { groups: [], truncated: false };
        const byId = new Map((await describeGroupsBatched(a, ids)).map((d) => [d.groupId, d]));
        const result: MqConsumerGroup[] = ids.map((groupId) => {
          const desc = byId.get(groupId);
          const overview = overviews.get(groupId);
          const decoded = desc
            ? desc.members.flatMap((m) => decodeMemberAssignment(m.memberAssignment))
            : [];
          return {
            groupId,
            state: desc?.state ?? 'Unknown',
            protocolType: desc?.protocolType ?? overview?.protocolType ?? '',
            members: desc?.members.length ?? 0,
            topics: uniqueTopics(decoded)
          };
        });
        return { groups: result, truncated };
      });
    },
    /**
     * 消费组详情：成员（含分配解码）+ 各分区已提交位点与堆积。
     * 位点来源 fetchOffsets（不带 topics = 该组全部已提交位点），末端位点来源 fetchTopicOffsets；
     * 末端位点与提交位点相减得 lag（纯函数 aggregatePartitionLags 处理归一 / 钳制 / 汇总）。
     * 组不存在 / 无提交时返回空分区表（不报错），便于 UI 展示「无堆积」。
     */
    async describeConsumerGroup(groupId) {
      return withAdmin(kafka, async (a) => {
        const { groups } = await a.describeGroups([groupId]);
        const desc = groups.find((g) => g.groupId === groupId);
        const members: MqConsumerGroupMember[] = (desc?.members ?? []).map((m) => ({
          memberId: m.memberId,
          clientId: m.clientId,
          clientHost: m.clientHost,
          assignments: assignmentLabels(decodeMemberAssignment(m.memberAssignment))
        }));
        // 该组全部已提交位点（topics 省略 = 所有已提交主题）
        const committed = await a.fetchOffsets({ groupId });
        const topics = committed.map((c) => c.topic);
        // 末端位点：逐主题拉取；主题已被删除 / 无权访问时跳过（不阻断其余主题展示）
        const endOffsets = await Promise.allSettled(topics.map((t) => a.fetchTopicOffsets(t)));
        const endByTopic = new Map<string, Map<number, number>>();
        endOffsets.forEach((r, i) => {
          if (r.status !== 'fulfilled') return;
          const map = new Map<number, number>();
          for (const p of r.value) {
            const high = Number(p.high);
            map.set(p.partition, Number.isFinite(high) ? high : 0);
          }
          endByTopic.set(topics[i], map);
        });
        const entries = [];
        for (const { topic, partitions } of committed) {
          const endForTopic = endByTopic.get(topic);
          if (!endForTopic) continue; // 主题不可访问：跳过该主题的分区
          for (const p of partitions) {
            entries.push({
              topic,
              partition: p.partition,
              currentOffset: normalizeOffset(p.offset),
              logEndOffset: endForTopic.get(p.partition) ?? 0
            });
          }
        }
        const { partitions, totalLag } = aggregatePartitionLags(entries);
        return {
          groupId,
          state: desc?.state ?? 'Unknown',
          members,
          partitions,
          totalLag
        } satisfies MqConsumerGroupDetail;
      });
    },
    /**
     * 重置消费组位点（危险操作）：先取各分区日志边界，按模式算出目标位点，再 setOffsets 提交。
     * 组必须处于非活跃状态（kafkajs 会在组运行时报错，由 handler 映射为可操作中文提示）。
     * 返回受影响分区数。
     */
    async resetOffsets(groupId, topic, mode, offset) {
      const nameErr = validateKafkaTopic(topic);
      if (nameErr) throw new Error(nameErr);
      return withAdmin(kafka, async (a) => {
        const raw = await a.fetchTopicOffsets(topic);
        if (raw.length === 0) throw new Error('该主题没有可用分区');
        const bounds = raw.map((p) => {
          const low = Number(p.low);
          const high = Number(p.high);
          return {
            partition: p.partition,
            low: Number.isFinite(low) ? low : 0,
            high: Number.isFinite(high) ? high : 0
          };
        });
        const partitions = computeResetOffsets(bounds, mode, offset);
        await a.setOffsets({ groupId, topic, partitions });
        return partitions.length;
      });
    },
    /**
     * 集群概览指标。
     * Kafka 的协议层不暴露 broker 资源与吞吐（要 JMX 或 Prometheus 导出器），
     * 因此这里只给「集群规模」这类能从 admin API 真实拿到的数字，不做假数据；
     * 单主题位点与堆积由「消费组」视图提供（handler 在 note 里说明）。
     */
    async metrics() {
      return withAdmin(kafka, async (a) => {
        const [cluster, topics, groupList] = await Promise.all([
          a.describeCluster(),
          a.listTopics(),
          a.listGroups()
        ]);
        return [
          {
            title: '集群',
            metrics: [
              metric('Broker 数', formatCount(cluster.brokers.length), {
                // broker 列表放 hint：节点不多时比单独一列更好读
                hint: cluster.brokers.map((b) => `${b.nodeId}（${b.host}:${b.port}）`).join('、')
              }),
              metric('集群 ID', cluster.clusterId ?? '—')
            ]
          },
          {
            title: '对象',
            metrics: [
              metric('主题', formatCount(topics.length)),
              metric('消费组', formatCount(groupList.groups.length))
            ]
          }
        ];
      });
    }
  };
  return driver;
}
