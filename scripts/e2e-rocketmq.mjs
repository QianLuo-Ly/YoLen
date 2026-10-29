// RocketMQ e2e 手动验证脚本（需本地 RocketMQ 5.x proxy，默认 localhost:8081）：
//   node scripts/e2e-rocketmq.mjs [host] [port]
// 用法与 src/main/ipc/handlers/mq/rocketmq.ts 驱动保持一致（同选项、同探测、同 tail 语义），
// 驱动改动后可用本脚本对真实 broker 回归。
import { setTimeout as delay } from 'node:timers/promises';

const host = process.argv[2] ?? 'localhost';
const port = Number(process.argv[3]) || 8081;
const client = await import('rocketmq-client-nodejs');
const { Producer, SimpleConsumer, NotFoundException } = client;

const silentLogger = {
  info() {},
  warn() {},
  error(...args) {
    console.error('[e2e:error]', ...args);
  },
  debug() {}
};
const baseOptions = {
  endpoints: `${host}:${port}`,
  namespace: '',
  sslEnabled: false,
  requestTimeout: 3_000,
  logger: silentLogger
};

let failed = 0;
const ok = (name) => console.log(`  ✓ ${name}`);
const bad = (name, e) => {
  failed++;
  console.error(`  ✗ ${name}: ${e?.message ?? e}`);
};

// ── 1. 连接 + 路由探测（NOT_FOUND 视为连通，同驱动逻辑） ──────────
console.log(`[1] 建连 + 探测（${host}:${port}）`);
const producer = new Producer(baseOptions);
try {
  await producer.startup();
  try {
    await producer.getRouteData('yolen-connectivity-probe');
    ok('探测返回路由（探测主题存在，罕见但无害）');
  } catch (error) {
    if (error instanceof NotFoundException) ok('探测 NOT_FOUND = gRPC 链路与 proxy 存活');
    else throw error;
  } finally {
    producer.topics.delete('yolen-connectivity-probe');
  }
} catch (error) {
  bad('建连/探测', error);
  await producer.shutdown().catch(() => {});
  process.exit(1);
}

// ── 2. 发送（keys / tag / properties，同驱动 publish 语义） ──────────
console.log('[2] 发送消息（topic=yolen-e2e-test）');
const TOPIC = 'yolen-e2e-test';
try {
  for (let i = 1; i <= 3; i++) {
    const { tag, properties } = { tag: 'e2e', properties: new Map([['seq', String(i)]]) };
    await producer.send({
      topic: TOPIC,
      body: Buffer.from(JSON.stringify({ n: i, ts: Date.now() }), 'utf8'),
      tag,
      keys: [`k${i}`],
      properties
    });
  }
  ok('发送 3 条（tag=e2e, keys, properties）');
} catch (error) {
  bad('发送', error);
  await producer.shutdown().catch(() => {});
  process.exit(1);
}

// ── 3. 拉取（SimpleConsumer 拉后即 ack，同驱动 tail 语义） ──────────
console.log('[3] SimpleConsumer 拉取 + ack');
try {
  const consumer = new SimpleConsumer({
    ...baseOptions,
    consumerGroup: 'yolen-e2e-group',
    subscriptions: new Map([[TOPIC, '*']]),
    awaitDuration: 3_000
  });
  await consumer.startup();
  // 自动创建的 topic/组在 broker 侧就绪有延迟，轮询重试
  let views = [];
  for (let attempt = 1; attempt <= 10 && views.length < 3; attempt++) {
    await delay(1000);
    views = await consumer.receive(10);
  }
  if (views.length === 0) throw new Error('10 次轮询未拉到任何消息（自动创建未生效？）');
  const sample = views[0];
  const body = sample.body.toString('utf8');
  console.log(
    `    拉到 ${views.length} 条；首条 body=${body.slice(0, 60)} tag=${sample.tag ?? '(无)'} keys=${JSON.stringify(sample.keys)}`
  );
  if (!body.includes('"n"')) throw new Error(`消息体异常: ${body}`);
  if (sample.tag !== 'e2e') throw new Error(`Tag 丢失: ${String(sample.tag)}`);
  ok(`拉取与内容校验（${views.length} 条，tag/keys 保留）`);
  const ackResults = await Promise.allSettled(views.map((v) => consumer.ack(v)));
  const ackOk = ackResults.filter((r) => r.status === 'fulfilled').length;
  if (ackOk !== views.length) throw new Error(`ack 失败 ${views.length - ackOk} 条`);
  ok(`ack 全部成功（${ackOk} 条）`);
  await consumer.shutdown();
} catch (error) {
  bad('拉取/ack', error);
}

// ── 4. 连错端口（9876 NameServer）→ 应报 UNAVAILABLE/UNIMPLEMENTED ──────────
console.log('[4] 连错端口（9876 NameServer remoting）→ 预期 UNAVAILABLE 或 UNIMPLEMENTED');
try {
  const wrong = new Producer({ ...baseOptions, endpoints: `${host}:9876` });
  await wrong.startup();
  try {
    await wrong.getRouteData('yolen-connectivity-probe');
    bad('连错端口', new Error('连到 9876 竟然成功——NameServer 不该说 gRPC'));
  } catch (error) {
    const msg = String(error?.message ?? '').toLowerCase();
    // 纯 remoting 端口连 HTTP/2 握手都不完成 → UNAVAILABLE（实测 5.5.0）；UNIMPLEMENTED 为服务端显式拒绝
    if (msg.includes('unavailable') || msg.includes('unimplemented')) {
      ok(`非 gRPC 端口如期拒绝（${msg.includes('unavailable') ? 'UNAVAILABLE' : 'UNIMPLEMENTED'}）`);
    } else {
      bad('连错端口（错误类型不符，映射可能接不住）', error);
    }
  } finally {
    await wrong.shutdown().catch(() => {});
  }
} catch (error) {
  // startup 阶段抛出也算同类路径
  const msg = String(error?.message ?? '').toLowerCase();
  if (msg.includes('unavailable') || msg.includes('unimplemented')) {
    ok('非 gRPC 端口如期拒绝（startup 阶段）');
  } else {
    bad('连错端口（startup 阶段，错误类型不符）', error);
  }
}

await producer.shutdown();
console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项失败 ❌`);
process.exit(failed === 0 ? 0 : 1);
