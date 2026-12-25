import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { isTrustedSender } from '../../security/trust';
import { onRendererContextLost, registerQuitCleanup } from '../../lifecycle';
import { clearDriverCache } from '../../../drivers/loader';
import {
  IpcChannels,
  type MqBinding,
  type MqConnectionConfig,
  type MqConsumerGroup,
  type MqConsumerGroupDetail,
  type MqDeleteResult,
  type MqKind,
  type MqMetricsSnapshot,
  type MqOffsetResetMode,
  type MqPublishResult,
  type MqResetOffsetsResult,
  type MqTailResult
} from '@shared/types';
import {
  connectionIdsOwnedBy,
  connectionKindOf,
  connections,
  ensureMqDriver,
  friendlyMqOperateError,
  listMqDrivers,
  withMqTimeout
} from './util';
import { checkStringMap, isPlainObject } from '../../validateCommon';
import type { MqMessage } from '@shared/types';
import { compactGroups } from './metrics';
import { connectMq, disconnectMq, testMqConnection } from './service';
import { validateBindingParams, validateDestName, validateExchangeType } from './rabbitAdmin';
import { friendlyConsumerGroupError, MAX_CONSUMER_GROUPS } from './consumerGroup';
import {
  checkBody,
  checkBindingParams,
  checkConnectConfig,
  checkConsumerGroupId,
  checkDestName,
  checkId,
  checkKafkaTopicName,
  checkOffsetResetMode,
  checkOptionalNumber,
  checkOptionalString,
  checkResetOffset,
  checkTailCount
} from './validate';

/** 全局守卫（trust.ts）已统一校验「调用方可信」，handler 内保留 isTrustedSender 双保险*/
function requireTrusted(event: IpcMainInvokeEvent): void {
  if (!isTrustedSender(event)) throw new Error('IPC 调用来源不可信');
}

/**
 * headers 结构校验：字符串→字符串映射 + 键数 / 键长 / 值长 / 序列化上限
 * @param value 待校验 headers
 * @returns 错误信息字符串，合法返回 null
 */
export function checkHeaders(value: unknown): string | null {
  return checkStringMap(value, '自定义头', {
    maxCount: 100,
    maxKeyLen: 256,
    maxValueLen: 16 * 1024,
    maxSerializedBytes: 128 * 1024
  });
}

/**
 * 创建队列的 args 校验：键数 / 键长 / 标量值长度 / 序列化体积上限
 * @param value 待校验队列参数
 * @returns 错误信息字符串，合法返回 null
 */
export function checkQueueArgs(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return '队列参数不合法';
  const entries = Object.entries(value);
  if (entries.length > 32) return '队列参数过多（上限 32 条）';
  for (const [k, v] of entries) {
    if (!k.trim() || k.length > 256) return '队列参数名不合法';
    if (v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      return `队列参数 ${k} 的值类型不合法`;
    }
    if (typeof v === 'string' && v.length > 4096) return `队列参数 ${k} 的值超长`;
  }
  const serialized = JSON.stringify(value);
  if (serialized !== undefined && Buffer.byteLength(serialized, 'utf8') > 16 * 1024) {
    return '队列参数序列化后过大（上限 16KB）';
  }
  return null;
}

/** destType 白名单（队列/主题/交换机；未指定合法） */
const DEST_TYPE_SET = new Set(['queue', 'topic', 'exchange']);

/**
 * 各类型的指标能力说明（面板底部展示）。
 * 能力差异是协议事实，不是实现偷懒：RocketMQ 的 gRPC 客户端没有管理面，
 * Kafka 的 broker 资源指标只存在于 JMX/Prometheus —— 不说明白，用户会以为工具坏了。
 */
const METRICS_NOTES: Partial<Record<MqKind, string>> = {
  kafka:
    'Kafka 协议不暴露 broker 资源与吞吐指标（需 JMX 或 Prometheus 导出器）；分区位点与堆积请到「消费组」视图查看',
  rocketmq:
    'RocketMQ 的 gRPC 客户端没有 broker 管理面，无法读取指标；请通过控制台或 Prometheus 导出器查看',
  activemq: '指标来自 Jolokia 管理 API；连接配置未填写管理端口时无法读取'
};

export function registerMqHandlers(): void {
  ipcMain.handle(IpcChannels.MQ_ENSURE_DRIVER, async (event, kind: MqKind) => {
    requireTrusted(event);
    if (typeof kind !== 'string' || !kind) throw new Error('驱动类型不合法');
    const res = await ensureMqDriver(kind);
    // 重新下载后使已缓存的旧驱动模块失效（升级后加载新版本）
    if (res.ok) clearDriverCache();
    return res;
  });
  ipcMain.handle(IpcChannels.MQ_LIST_DRIVERS, (event) => {
    requireTrusted(event);
    return listMqDrivers();
  });
  ipcMain.handle(IpcChannels.MQ_TEST, (event, cfg: MqConnectionConfig) => {
    requireTrusted(event);
    const err = checkConnectConfig(cfg);
    if (err) return { ok: false, error: err };
    return testMqConnection(cfg);
  });
  ipcMain.handle(IpcChannels.MQ_CONNECT, (event, cfg: MqConnectionConfig) => {
    requireTrusted(event);
    const err = checkConnectConfig(cfg);
    if (err) return { ok: false, error: err };
    // 传入发起方渲染上下文：上下文失效（关窗/刷新/崩溃）时按归属回收该连接
    return connectMq(cfg, event.sender);
  });
  // 在线连接 id 列表：渲染层挂载 / HMR 重载后镜像连接池（正常路径由 MQ_CONNECTED_CHANGED 推送维持）
  ipcMain.handle(IpcChannels.MQ_LIST_CONNECTED, (event) => {
    requireTrusted(event);
    return [...connections.keys()];
  });
  ipcMain.handle(IpcChannels.MQ_DISCONNECT, async (event, id: string) => {
    requireTrusted(event);
    const err = checkId(id);
    if (err) throw new Error(err);
    await disconnectMq(id);
  });
  ipcMain.handle(IpcChannels.MQ_LIST_DESTINATIONS, async (event, id: string) => {
    requireTrusted(event);
    const err = checkId(id);
    if (err) return { destinations: [], error: err };
    const driver = connections.get(id);
    if (!driver) return { destinations: [], error: '连接未建立' };
    try {
      return await withMqTimeout(
        () => driver.listDestinations(),
        '读取列表超时：连接可能已断开，请重新连接'
      );
    } catch (error) {
      return { destinations: [], error: friendlyMqOperateError(id, error) };
    }
  });
  ipcMain.handle(
    IpcChannels.MQ_TAIL,
    async (
      event,
      id: string,
      destination: string,
      count: number,
      destType?: 'queue' | 'topic' | 'exchange'
    ): Promise<MqTailResult> => {
      requireTrusted(event);
      const err =
        checkId(id) ??
        checkDestName(destination) ??
        checkTailCount(count) ??
        (destType !== undefined && !DEST_TYPE_SET.has(destType) ? '目的地类型不合法' : null);
      if (err) return { ok: false, messages: [], error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, messages: [], error: '连接未建立' };
      // count 边界钳制：负数/NaN/超大值会导致死循环或长时间等待（1~500）
      const safeCount = Math.min(Math.max(Math.floor(Number(count) || 1), 1), 500);
      try {
        let messages: MqMessage[];
        let truncated = false;
        if (driver.tailWithLimit) {
          const res = await withMqTimeout(
            () => driver.tailWithLimit!(destination, safeCount, destType),
            '拉取超时：连接可能已断开，请重新连接'
          );
          messages = res.messages;
          truncated = res.truncated;
        } else {
          messages = await withMqTimeout(
            () => driver.tail(destination, safeCount, destType),
            '拉取超时：连接可能已断开，请重新连接'
          );
        }
        const result: MqTailResult = truncated
          ? { ok: true, messages, truncated: true }
          : { ok: true, messages };
        return result;
      } catch (error) {
        return { ok: false, messages: [], error: friendlyMqOperateError(id, error) };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_PUBLISH,
    async (
      event,
      id: string,
      destination: string,
      body: string,
      headers?: Record<string, string>,
      key?: string,
      destType?: 'queue' | 'topic' | 'exchange',
      persist?: boolean,
      /** 延迟/定时投递毫秒数（仅 RocketMQ 生效；上限 3 天对齐 broker timerMaxDelaySec 默认值） */
      delayMs?: number
    ): Promise<MqPublishResult> => {
      requireTrusted(event);
      const DELAY_MS_MAX = 3 * 24 * 60 * 60 * 1000;
      const err =
        checkId(id) ??
        checkDestName(destination) ??
        checkBody(body) ??
        checkHeaders(headers) ??
        checkOptionalString(key, '消息键') ??
        (destType !== undefined && !DEST_TYPE_SET.has(destType) ? '目的地类型不合法' : null) ??
        (persist !== undefined && typeof persist !== 'boolean' ? '持久化标记类型不合法' : null) ??
        checkOptionalNumber(delayMs, '延迟投递', 1, DELAY_MS_MAX);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      try {
        await withMqTimeout(
          () => driver.publish(destination, body, headers, key, destType, persist, delayMs),
          // 超时后消息可能已实际入队（写入成功但响应丢失）：提示先检查队列，避免盲目重发造成重复
          '发送超时：连接可能已断开；消息可能已发出，请先到队列确认再决定是否重发'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_PURGE,
    async (event, id: string, destination: string): Promise<MqPublishResult> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkDestName(destination);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.purge) {
        return { ok: false, error: '当前消息队列类型不支持清空消息（支持 RabbitMQ / ActiveMQ）' };
      }
      try {
        await withMqTimeout(
          () => driver.purge!(destination),
          '清空超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_MESSAGE,
    async (event, id: string, destination: string, body: string): Promise<MqDeleteResult> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkDestName(destination) ?? checkBody(body);
      if (err) return { ok: false, deleted: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, deleted: false, error: '连接未建立' };
      if (!driver.deleteMessage) {
        return {
          ok: false,
          deleted: false,
          error: '当前消息队列类型不支持删除单条消息（仅 RabbitMQ 支持）'
        };
      }
      try {
        const deleted = await withMqTimeout(
          () => driver.deleteMessage!(destination, body),
          '删除超时：连接可能已断开，请重新连接'
        );
        return { ok: true, deleted };
      } catch (error) {
        return { ok: false, deleted: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_LIST_BINDINGS,
    async (
      event,
      id: string,
      exchange: string
    ): Promise<{ ok: boolean; bindings?: MqBinding[]; error?: string }> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkDestName(exchange);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.listBindings)
        return { ok: false, error: '当前消息队列类型不支持绑定管理（仅 RabbitMQ 支持）' };
      try {
        const bindings = await withMqTimeout(
          () => driver.listBindings!(exchange),
          '读取绑定超时：连接可能已断开，请重新连接'
        );
        return { ok: true, bindings };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_BIND_QUEUE,
    async (
      event,
      id: string,
      exchange: string,
      queue: string,
      routingKey: string
    ): Promise<{ ok: boolean; error?: string }> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkBindingParams(exchange, queue, routingKey);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.bindQueue)
        return { ok: false, error: '当前消息队列类型不支持绑定管理（仅 RabbitMQ 支持）' };
      const bindErr = validateBindingParams(exchange, queue, routingKey);
      if (bindErr) return { ok: false, error: bindErr };
      try {
        await withMqTimeout(
          () => driver.bindQueue!(exchange, queue, routingKey),
          '绑定超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_UNBIND_QUEUE,
    async (
      event,
      id: string,
      exchange: string,
      queue: string,
      routingKey: string
    ): Promise<{ ok: boolean; error?: string }> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkBindingParams(exchange, queue, routingKey);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.unbindQueue)
        return { ok: false, error: '当前消息队列类型不支持绑定管理（仅 RabbitMQ 支持）' };
      const unbindErr = validateBindingParams(exchange, queue, routingKey);
      if (unbindErr) return { ok: false, error: unbindErr };
      try {
        await withMqTimeout(
          () => driver.unbindQueue!(exchange, queue, routingKey),
          '解除绑定超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_CREATE_QUEUE,
    async (
      event,
      id: string,
      name: string,
      opts?: {
        durable?: boolean;
        args?: Record<string, unknown>;
        destType?: 'queue' | 'topic';
        numPartitions?: number;
        replicationFactor?: number;
      }
    ): Promise<{ ok: boolean; error?: string }> => {
      requireTrusted(event);
      const err =
        checkId(id) ??
        checkDestName(name) ??
        (opts !== undefined && (typeof opts !== 'object' || Array.isArray(opts))
          ? '创建选项不合法'
          : null) ??
        (opts?.durable !== undefined && typeof opts.durable !== 'boolean'
          ? '持久化标记类型不合法'
          : null) ??
        (opts?.destType !== undefined && opts.destType !== 'queue' && opts.destType !== 'topic'
          ? '目的地类型不合法'
          : null) ??
        checkOptionalNumber(opts?.numPartitions, '分区数', 1, 500) ??
        checkOptionalNumber(opts?.replicationFactor, '副本数', 1, 500) ??
        checkQueueArgs(opts?.args);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.createQueue)
        return {
          ok: false,
          error: '当前消息队列类型不支持创建队列/主题（支持 RabbitMQ / ActiveMQ / Kafka）'
        };
      // 名称校验（非空/长度上限）在服务端调用前拦截，防止空名误操作 vhost 根路径
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      try {
        await withMqTimeout(
          () => driver.createQueue!(name, opts),
          '创建队列超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_QUEUE,
    async (event, id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkDestName(name);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.deleteQueue)
        return {
          ok: false,
          error: '当前消息队列类型不支持删除队列/主题（支持 RabbitMQ / ActiveMQ / Kafka）'
        };
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      try {
        await withMqTimeout(
          () => driver.deleteQueue!(name),
          '删除队列超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_CREATE_EXCHANGE,
    async (
      event,
      id: string,
      name: string,
      type: string,
      opts?: { durable?: boolean }
    ): Promise<{ ok: boolean; error?: string }> => {
      requireTrusted(event);
      const err =
        checkId(id) ??
        checkDestName(name) ??
        (typeof type !== 'string' ? '交换机类型不合法' : null) ??
        (opts !== undefined && (typeof opts !== 'object' || Array.isArray(opts))
          ? '创建选项不合法'
          : null) ??
        (opts?.durable !== undefined && typeof opts.durable !== 'boolean'
          ? '持久化标记类型不合法'
          : null);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.createExchange)
        return { ok: false, error: '当前消息队列类型不支持创建交换机（仅 RabbitMQ 支持）' };
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      // 类型白名单：拒绝未知交换机类型，防止管理 API 误用
      const typeCheck = validateExchangeType(type);
      if (typeCheck.error) return { ok: false, error: typeCheck.error };
      try {
        await withMqTimeout(
          () => driver.createExchange!(name, typeCheck.type!, opts),
          '创建交换机超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_EXCHANGE,
    async (event, id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkDestName(name);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.deleteExchange)
        return { ok: false, error: '当前消息队列类型不支持删除交换机（仅 RabbitMQ 支持）' };
      const nameErr = validateDestName(name);
      if (nameErr) return { ok: false, error: nameErr };
      // amq.* 是 RabbitMQ 内置交换机（broker 自带），删除会被服务端拒绝，直接友好拦截
      // （用 trim 后的值比较，防 " amq.x" 之类空白前缀绕过）
      if (name.trim().startsWith('amq.')) {
        return { ok: false, error: 'amq.* 是 RabbitMQ 内置交换机，不可删除' };
      }
      try {
        await withMqTimeout(
          () => driver.deleteExchange!(name),
          '删除交换机超时：连接可能已断开，请重新连接'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyMqOperateError(id, error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_LIST_CONSUMER_GROUPS,
    async (
      event,
      id: string
    ): Promise<{
      ok: boolean;
      groups?: MqConsumerGroup[];
      truncated?: boolean;
      error?: string;
    }> => {
      requireTrusted(event);
      const err = checkId(id);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.listConsumerGroups) {
        return { ok: false, error: '当前消息队列类型不支持查看消费组（仅 Kafka 支持）' };
      }
      try {
        const res = await withMqTimeout(
          () => driver.listConsumerGroups!(MAX_CONSUMER_GROUPS),
          '读取消费组超时：连接可能已断开，请重新连接'
        );
        return { ok: true, groups: res.groups, truncated: res.truncated };
      } catch (error) {
        return { ok: false, error: friendlyConsumerGroupError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DESCRIBE_CONSUMER_GROUP,
    async (
      event,
      id: string,
      groupId: string
    ): Promise<{ ok: boolean; detail?: MqConsumerGroupDetail; error?: string }> => {
      requireTrusted(event);
      const err = checkId(id) ?? checkConsumerGroupId(groupId);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.describeConsumerGroup) {
        return { ok: false, error: '当前消息队列类型不支持查看消费组详情（仅 Kafka 支持）' };
      }
      try {
        const detail = await withMqTimeout(
          () => driver.describeConsumerGroup!(groupId),
          '读取消费组详情超时：连接可能已断开，请重新连接'
        );
        return { ok: true, detail };
      } catch (error) {
        return { ok: false, error: friendlyConsumerGroupError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_RESET_OFFSETS,
    async (
      event,
      id: string,
      groupId: string,
      topic: string,
      mode: MqOffsetResetMode,
      offset?: number
    ): Promise<MqResetOffsetsResult> => {
      requireTrusted(event);
      // 五项校验：id / groupId / topic（类型+长度+字符集）/ mode 白名单 / offset 非负整数
      const err =
        checkId(id) ??
        checkConsumerGroupId(groupId) ??
        checkKafkaTopicName(topic) ??
        checkOffsetResetMode(mode) ??
        (mode === 'offset' ? checkResetOffset(offset) : null);
      if (err) return { ok: false, error: err };
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      if (!driver.resetOffsets) {
        return { ok: false, error: '当前消息队列类型不支持重置位点（仅 Kafka 支持）' };
      }
      try {
        const partitions = await withMqTimeout(
          () => driver.resetOffsets!(groupId, topic, mode, offset),
          '重置位点超时：连接可能已断开，请重新连接'
        );
        return { ok: true, partitions };
      } catch (error) {
        return { ok: false, error: friendlyConsumerGroupError(error) };
      }
    }
  );

  ipcMain.handle(IpcChannels.MQ_METRICS, async (event, id: string): Promise<MqMetricsSnapshot> => {
    requireTrusted(event);
    const err = checkId(id);
    if (err) return { ok: false, error: err };
    const driver = connections.get(id);
    if (!driver) return { ok: false, error: '连接未建立' };
    const kind = connectionKindOf(id);
    const note = kind ? METRICS_NOTES[kind] : undefined;
    if (!driver.metrics) {
      // 能力缺口必须显式说明：空白面板会被误读成「broker 一切正常，只是没数据」
      return {
        ok: true,
        time: Date.now(),
        groups: [],
        note: note ?? '当前消息队列类型不支持读取监控指标'
      };
    }
    try {
      const groups = await withMqTimeout(
        () => driver.metrics!(),
        '读取监控指标超时：连接可能已断开，请重新连接'
      );
      const compacted = compactGroups(groups);
      // note 只用于解释「为什么没有数据」：已经拿到指标时再补一句能力说明是噪音
      return {
        ok: true,
        time: Date.now(),
        groups: compacted,
        note: compacted.length > 0 ? undefined : note
      };
    } catch (error) {
      return { ok: false, time: Date.now(), error: friendlyMqOperateError(id, error) };
    }
  });

  // 渲染上下文失效（关窗 / 整页刷新 / 渲染进程崩溃）时按归属回收该上下文发起的连接
  onRendererContextLost((contents) => {
    for (const id of connectionIdsOwnedBy(contents)) void disconnectMq(id);
  });
  // 应用退出时关闭全部 MQ 连接，并**等待**关闭完成（最长 3s 兜底）：
  // close 要提交 Kafka offset / 结束未 ack 消息，不等结算就退出会让 broker 侧留下悬挂会话
  registerQuitCleanup(async () => {
    await Promise.allSettled([...connections.keys()].map((id) => disconnectMq(id)));
  });
}
