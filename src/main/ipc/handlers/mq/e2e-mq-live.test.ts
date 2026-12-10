/**
 * MQ 真实例集成测试（e2e-mq-live.test.ts）。
 * 与 e2e-live.test.ts 共用驱动目录 junction 方案，连真实 broker。
 * 用 E2E_LIVE_MQ 选择类型（rabbitmq/kafka/...），未设置全跳过。
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MqConnectionConfig } from '@shared/types';

const LIVE = (process.env.E2E_LIVE_MQ ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const want = (k: string) => LIVE.includes(k) || LIVE.includes('all');

// 仅在有测试要跑时建驱动目录（npm test 无 E2E_LIVE_MQ 时全 skip，顶层建目录会泄漏）
const driverRoot = LIVE.length > 0 ? fs.mkdtempSync(path.join(os.tmpdir(), 'yolen-e2emq-')) : '';
if (driverRoot) {
  const driversNm = path.join(driverRoot, 'drivers', 'node_modules');
  fs.mkdirSync(path.dirname(driversNm), { recursive: true });
  const projectNm = path.resolve(__dirname, '../../../../../node_modules');
  fs.symlinkSync(projectNm, driversNm, process.platform === 'win32' ? 'junction' : 'dir');
}

vi.mock('electron', () => ({
  app: { getPath: () => driverRoot },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: (buf: Buffer) => buf.toString('utf8')
  },
  webContents: { getAllWebContents: () => [] }
}));

import { connectRabbit } from './rabbit';
import { connectKafka } from './kafka';
import { connectActiveMq } from './activemq';

describe.skipIf(!want('rabbitmq'))('RabbitMQ 真实例', () => {
  const cfg = (): MqConnectionConfig =>
    ({
      id: 'e2e-rabbit',
      kind: 'rabbitmq',
      name: 'e2e-rabbit',
      host: process.env.E2E_RABBIT_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_RABBIT_PORT ?? 5672),
      user: process.env.E2E_RABBIT_USER ?? 'guest',
      password: process.env.E2E_RABBIT_PASS ?? 'guest',
      vhost: '/'
    }) as MqConnectionConfig;

  it('建连 / 建队列 / 发布 / 拉取 / 删除队列 / 关闭全链路', async () => {
    const driver = await connectRabbit(cfg());
    try {
      const q = 'e2e-queue';
      await driver.createQueue?.(q, { durable: false });
      const dests = await driver.listDestinations();
      expect(dests.destinations.map((d) => d.name)).toContain(q);
      await driver.publish(q, JSON.stringify({ hello: 'world' }));
      // tail 拉最近消息（broker 刚发布可能需短暂等待；tail 内部有短轮询）
      const msgs = await driver.tail(q, 5, 'queue');
      expect(msgs.length).toBeGreaterThan(0);
      expect(msgs.some((m) => JSON.stringify(m.body).includes('world'))).toBe(true);
      await driver.deleteQueue?.(q);
    } finally {
      await driver.close();
    }
  });
});

describe.skipIf(!want('kafka'))('Kafka 真实例', () => {
  const cfg = (): MqConnectionConfig =>
    ({
      id: 'e2e-kafka',
      kind: 'kafka',
      name: 'e2e-kafka',
      host: process.env.E2E_KAFKA_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_KAFKA_PORT ?? 19092),
      user: '',
      password: ''
    }) as MqConnectionConfig;

  it('建连 / 建主题 / 发布 / tail 读历史消息 / 消费组列表 / 关闭全链路', async () => {
    const driver = await connectKafka(cfg());
    try {
      const topic = 'e2e-topic';
      await driver.createQueue?.(topic, { numPartitions: 1, replicationFactor: 1 });
      const dests = await driver.listDestinations();
      expect(dests.destinations.map((d) => d.name)).toContain(topic);
      await driver.publish(topic, JSON.stringify({ kafka: 'hello' }));
      const msgs = await driver.tail(topic, 5, 'topic');
      expect(msgs.length).toBeGreaterThan(0);
      expect(msgs.some((m) => JSON.stringify(m.body).includes('hello'))).toBe(true);
      const groups = await driver.listConsumerGroups?.(100);
      expect(groups).toBeDefined();
    } finally {
      await driver.close();
    }
  }, 30_000);
});

describe.skipIf(!want('activemq'))('ActiveMQ Classic 真实例', () => {
  const cfg = (): MqConnectionConfig =>
    ({
      id: 'e2e-amq',
      kind: 'activemq',
      name: 'e2e-amq',
      host: process.env.E2E_AMQ_HOST ?? '127.0.0.1',
      port: Number(process.env.E2E_AMQ_PORT ?? 61613),
      user: process.env.E2E_AMQ_USER ?? 'admin',
      password: process.env.E2E_AMQ_PASS ?? 'admin'
      // 不配 adminPort：STOMP 裸名即队列语义，核心收发不依赖 Jolokia
    }) as MqConnectionConfig;

  it('建连 / STOMP 发布 / tail 拉取 / 关闭全链路', async () => {
    const driver = await connectActiveMq(cfg());
    try {
      const q = 'e2e-amq-queue';
      await driver.publish(q, JSON.stringify({ amq: 'hello' }));
      const msgs = await driver.tail(q, 5, 'queue');
      expect(msgs.length).toBeGreaterThan(0);
      expect(msgs.some((m) => JSON.stringify(m.body).includes('hello'))).toBe(true);
    } finally {
      await driver.close();
    }
  }, 30_000);
});

afterAll(() => {
  if (driverRoot) fs.rmSync(driverRoot, { recursive: true, force: true });
});
