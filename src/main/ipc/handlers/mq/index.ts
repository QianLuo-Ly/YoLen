import { app, ipcMain } from 'electron';
import { clearDriverCache } from '../../../drivers/loader';
import {
  IpcChannels,
  type MqBinding,
  type MqConnectionConfig,
  type MqDeleteResult,
  type MqKind,
  type MqPublishResult,
  type MqTailResult
} from '@shared/types';
import { connections, ensureMqDriver, listMqDrivers, safeString, withMqTimeout } from './util';
import { connectMq, disconnectMq, testMqConnection } from './service';
import { validateBindingParams, validateDestName, validateExchangeType } from './rabbitAdmin';

export function registerMqHandlers(): void {
  ipcMain.handle(IpcChannels.MQ_ENSURE_DRIVER, async (_e, kind: MqKind) => {
    const res = await ensureMqDriver(kind);
    // 重新下载后使已缓存的旧驱动模块失效（升级后加载新版本）
    if (res.ok) clearDriverCache();
    return res;
  });
  ipcMain.handle(IpcChannels.MQ_LIST_DRIVERS, () => listMqDrivers());
  ipcMain.handle(IpcChannels.MQ_TEST, (_e, cfg: MqConnectionConfig) => testMqConnection(cfg));
  ipcMain.handle(IpcChannels.MQ_CONNECT, (_e, cfg: MqConnectionConfig) => connectMq(cfg));
  ipcMain.handle(IpcChannels.MQ_IS_CONNECTED, (_e, id: string) => connections.has(id));
  ipcMain.handle(IpcChannels.MQ_DISCONNECT, (_e, id: string) => disconnectMq(id));
  ipcMain.handle(IpcChannels.MQ_LIST_DESTINATIONS, async (_e, id: string) => {
    const driver = connections.get(id);
    if (!driver) return { destinations: [], error: '连接未建立' };
    try {
      return await withMqTimeout(
        () => driver.listDestinations(),
        '读取列表超时：连接可能已断开，请重新连接'
      );
    } catch (error) {
      return { destinations: [], error: safeString(error) ?? '读取列表失败' };
    }
  });
  ipcMain.handle(
    IpcChannels.MQ_TAIL,
    async (
      _e,
      id: string,
      destination: string,
      count: number,
      destType?: 'queue' | 'topic' | 'exchange'
    ): Promise<MqTailResult> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, messages: [], error: '连接未建立' };
      // count 边界钳制：负数/NaN/超大值会导致死循环或长时间等待（1~500）
      const safeCount = Math.min(Math.max(Math.floor(Number(count) || 1), 1), 500);
      try {
        const messages = await withMqTimeout(
          () => driver.tail(destination, safeCount, destType),
          '拉取超时：连接可能已断开，请重新连接'
        );
        return { ok: true, messages };
      } catch (error) {
        return { ok: false, messages: [], error: safeString(error) ?? '拉取失败' };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_PUBLISH,
    async (
      _e,
      id: string,
      destination: string,
      body: string,
      headers?: Record<string, string>,
      key?: string,
      destType?: 'queue' | 'exchange',
      persist?: boolean
    ): Promise<MqPublishResult> => {
      const driver = connections.get(id);
      if (!driver) return { ok: false, error: '连接未建立' };
      try {
        await withMqTimeout(
          () => driver.publish(destination, body, headers, key, destType, persist),
          // 超时后消息可能已实际入队（写入成功但响应丢失）：提示先检查队列，避免盲目重发造成重复
          '发送超时：连接可能已断开；消息可能已发出，请先到队列确认再决定是否重发'
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: safeString(error) ?? '发送失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_PURGE,
    async (_e, id: string, destination: string): Promise<MqPublishResult> => {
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
        return { ok: false, error: safeString(error) ?? '清空失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_MESSAGE,
    async (_e, id: string, destination: string, body: string): Promise<MqDeleteResult> => {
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
        return { ok: false, deleted: false, error: safeString(error) ?? '删除失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_LIST_BINDINGS,
    async (
      _e,
      id: string,
      exchange: string
    ): Promise<{ ok: boolean; bindings?: MqBinding[]; error?: string }> => {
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
        return { ok: false, error: safeString(error) ?? '读取绑定失败' };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_BIND_QUEUE,
    async (
      _e,
      id: string,
      exchange: string,
      queue: string,
      routingKey: string
    ): Promise<{ ok: boolean; error?: string }> => {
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
        return { ok: false, error: safeString(error) ?? '绑定失败' };
      }
    }
  );
  ipcMain.handle(
    IpcChannels.MQ_UNBIND_QUEUE,
    async (
      _e,
      id: string,
      exchange: string,
      queue: string,
      routingKey: string
    ): Promise<{ ok: boolean; error?: string }> => {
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
        return { ok: false, error: safeString(error) ?? '解除绑定失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_CREATE_QUEUE,
    async (
      _e,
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
        return { ok: false, error: safeString(error) ?? '创建队列失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_QUEUE,
    async (_e, id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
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
        return { ok: false, error: safeString(error) ?? '删除队列失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_CREATE_EXCHANGE,
    async (
      _e,
      id: string,
      name: string,
      type: string,
      opts?: { durable?: boolean }
    ): Promise<{ ok: boolean; error?: string }> => {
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
        return { ok: false, error: safeString(error) ?? '创建交换机失败' };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.MQ_DELETE_EXCHANGE,
    async (_e, id: string, name: string): Promise<{ ok: boolean; error?: string }> => {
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
        return { ok: false, error: safeString(error) ?? '删除交换机失败' };
      }
    }
  );

  // 应用退出时统一关闭全部 MQ 连接（长连接常驻主进程，不随窗口销毁释放）
  app.on('before-quit', () => {
    const ids = [...connections.keys()];
    void Promise.allSettled(ids.map((id) => disconnectMq(id)));
  });
}
