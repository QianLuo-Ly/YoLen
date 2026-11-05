/**
 * rocketmq.ts 真模块集成冒烟测试（需要本地 RocketMQ 5.x proxy，默认 localhost:8081）。
 *
 * 与纯函数单测的差异：加载**真实的 connectRocketMq 驱动与官方 rocketmq-client-nodejs**，
 * 仅 mock electron（app.getPath 指向项目内临时驱动根，官方包复制进去，依赖沿父级解析到
 * 项目 node_modules）。覆盖：建连探测 / publish+tail 往返（tag/keys/headers 保真）/ 延迟消息 /
 * tail 不存在主题的错误 / close。
 *
 * 运行前提（broker 不可达时整组自动跳过，不影响门禁）：
 *   1. RocketMQ 5.x proxy 可达（本地 Docker 参考 .workbuddy/memory/2026-10-25.md 的容器起法，
 *      关键：broker.conf 设 brokerIP1=<宿主可达 IP>）
 *   2. 预建主题与消费组（gRPC 客户端无法自动创建）：
 *        docker exec rmqbroker sh mqadmin updateTopic -n rmqnamesrv:9876 -c DefaultCluster -t yolen-e2e-test
 *        docker exec rmqbroker sh mqadmin updateTopic -n rmqnamesrv:9876 -c DefaultCluster -t yolen-e2e-delay -a "+message.type=DELAY"
 *        docker exec rmqbroker sh mqadmin updateSubGroup -n rmqnamesrv:9876 -c DefaultCluster -g yolen-e2e-group
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { connectRocketMq, splitTagHeader } from './rocketmq';
import type { MqConnectionConfig } from '@shared/types';

const HOST = process.env['YOLEN_MQ_E2E_HOST'] ?? 'localhost';
const PORT = Number(process.env['YOLEN_MQ_E2E_PORT']) || 8081;
const TOPIC = 'yolen-e2e-test';
const DELAY_TOPIC = 'yolen-e2e-delay'; // 须为 DELAY 类型主题（-a +message.type=DELAY）
const GROUP = 'yolen-e2e-group';

// 驱动根放在项目 node_modules 内：<root>/drivers/node_modules/<pkg> 的依赖解析会沿父级
// 命中项目 node_modules（@grpc/grpc-js 等无需复制）
const SMOKE_ROOT = path.join(process.cwd(), 'node_modules', '.yolen-mq-smoke');

// 真网络 IO 受全量并行负载影响（隔离单跑 3s、全量下可到 10s+）：本文件放宽超时
vi.setConfig({ testTimeout: 120_000, hookTimeout: 30_000 });

// ── electron 桩：驱动目录路径 + 无操作 safeStorage/webContents ──────────
vi.mock('electron', () => ({
  app: { getPath: () => SMOKE_ROOT },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: (buf: Buffer) => buf.toString('utf8')
  },
  webContents: { getAllWebContents: () => [] }
}));

/** TCP 快探（同步）：broker 不可达时跳过整组（describe.skipIf 需要收集期同步值） */
function probeBrokerSync(): boolean {
  const res = spawnSync(
    process.execPath,
    [
      '-e',
      `const n=require('net').connect({host:${JSON.stringify(HOST)},port:${PORT},timeout:800},()=>{n.destroy();process.exit(0)});n.on('timeout',()=>{n.destroy();process.exit(1)});n.on('error',()=>process.exit(1));`
    ],
    { timeout: 5000 }
  );
  return res.status === 0;
}

// grpc-js 认 http_proxy(s) 环境变量：清掉，避免本机代理劫持 gRPC 连接
// （vitest 默认按文件隔离 worker，不影响其他测试文件）
for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
  delete process.env[k];
}

const brokerUp = probeBrokerSync();

if (brokerUp) {
  // 复制真实驱动包到临时驱动根（幂等：存在即跳过）
  const dest = path.join(SMOKE_ROOT, 'drivers', 'node_modules', 'rocketmq-client-nodejs');
  if (!fs.existsSync(dest)) {
    fs.cpSync(path.join(process.cwd(), 'node_modules', 'rocketmq-client-nodejs'), dest, {
      recursive: true
    });
  }
}

/** 驱动契约的类型面（避免在 typeof 里用非空断言的解析问题） */
type RocketMqDriver = Awaited<ReturnType<typeof connectRocketMq>>;
type RocketMqMessage = Awaited<ReturnType<RocketMqDriver['tail']>>[number];

const cfg = {
  id: 'smoke-rocketmq',
  name: 'smoke',
  kind: 'rocketmq',
  host: HOST,
  port: PORT,
  user: '',
  password: '',
  consumerGroup: GROUP
} as MqConnectionConfig;

describe.skipIf(!brokerUp)('rocketmq 真驱动集成冒烟（本地 5.x proxy）', () => {
  let driver: RocketMqDriver | null = null;

  afterAll(async () => {
    await driver?.close().catch(() => {});
    // 临时驱动根清理（复制包体积不小，不留垃圾）
    fs.rmSync(SMOKE_ROOT, { recursive: true, force: true });
  });

  it('建连（探测 NOT_FOUND 视为连通）+ listDestinations 降级提示', async () => {
    driver = await connectRocketMq(cfg);
    const { destinations, error } = await driver.listDestinations();
    expect(destinations).toEqual([]);
    expect(error).toContain('不支持列出主题');
  });

  it('publish + tail 往返：body/Tag/keys/自定义属性保真', async () => {
    expect(driver).not.toBeNull();
    const body = JSON.stringify({ smoke: true, n: 1, ts: Date.now() });
    await driver!.publish(TOPIC, body, { tag: 'smoke', src: 'yolen' }, 'smoke-key-1');
    // SimpleConsumer 单次只拉一个队列（8 写队列），轮询重试直至命中本次消息
    let hit: RocketMqMessage | undefined;
    for (let i = 0; i < 20 && !hit; i++) {
      const msgs = await driver!.tail(TOPIC, 50);
      hit = msgs.find((m) => m.body === body);
    }
    expect(hit, '20 次轮询内未拉到本次发送的消息').toBeTruthy();
    expect(hit!.format).toBe('json');
    expect(hit!.key).toBe('smoke-key-1');
    expect(hit!.headers?.['TAG']).toBe('smoke');
    expect(hit!.headers?.['src']).toBe('yolen');
    expect(hit!.timestamp).toBeGreaterThan(0);
  });

  it('延迟消息：deliveryTimestamp 生效（到点前不可见，到点后可拉）', async () => {
    expect(driver).not.toBeNull();
    const body = JSON.stringify({ smoke: 'delayed', ts: Date.now() });
    // 延迟 10s：消费者启动（首次建连可达数秒）会吃掉短延迟，太短会误判「提前可见」
    await driver!.publish(DELAY_TOPIC, body, undefined, undefined, undefined, undefined, 10_000);
    // 立即拉一轮：距投递还有 ~9s，不应出现
    const early = await driver!.tail(DELAY_TOPIC, 50);
    expect(
      early.find((m) => m.body === body),
      '延迟消息提前可见'
    ).toBeUndefined();
    // 到点后轮询直至出现（上限 25s）
    let late: RocketMqMessage | undefined;
    for (let i = 0; i < 12 && !late; i++) {
      await new Promise((r) => setTimeout(r, 2_000));
      const msgs = await driver!.tail(DELAY_TOPIC, 50);
      late = msgs.find((m) => m.body === body);
    }
    expect(late, '25s 内未拉到延迟消息').toBeTruthy();
  }, 45_000);

  it('tail 不存在主题：报错且错误信息可映射（含主题不存在语义）', async () => {
    expect(driver).not.toBeNull();
    await expect(driver!.tail('yolen-no-such-topic-xyz', 10)).rejects.toThrow(
      /not exist|no route|route/i
    );
  });

  it('splitTagHeader：tag 头提取与大小写不敏感', () => {
    expect(splitTagHeader({ TAG: 'a', Tag: 'b', x: '1' })).toEqual({
      tag: 'b',
      properties: new Map([['x', '1']])
    });
    expect(splitTagHeader(undefined)).toEqual({});
  });

  it('close：关停 Producer 无异常', async () => {
    expect(driver).not.toBeNull();
    await driver!.close();
    driver = null;
  });
});
