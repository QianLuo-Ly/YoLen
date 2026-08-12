import type * as Kafkajs from 'kafkajs';
import type { MqConnectionConfig, MqMessage } from '@shared/types';
import { detectFormat, loadMqDriver, resolveSecret, TAIL_TIMEOUT_MS, type MqDriver } from './util';

// ── Kafka（kafkajs） ─────────────────────────────────────────────────


export async function connectKafka(cfg: MqConnectionConfig): Promise<MqDriver> {
  const { Kafka } = loadMqDriver('kafka') as typeof Kafkajs;
  const kafka = new Kafka({
    clientId: 'yolen',
    brokers: [`${cfg.host}:${cfg.port}`],
    ...(cfg.user
      ? {
          sasl: {
            mechanism: 'plain' as const,
            username: cfg.user,
            password: resolveSecret(cfg.password || '')
          }
        }
      : {})
  });
  // 轻量校验：admin 可连接即视为连通
  const admin = kafka.admin();
  await admin.connect();
  await admin.disconnect();

  return {
    async close() {
      // kafkajs 连接为惰性，无需显式关闭
    },
    async listDestinations() {
      const a = kafka.admin();
      await a.connect();
      try {
        const topics = await a.listTopics();
        return { destinations: topics.map((t) => ({ name: t, type: 'topic' as const })) };
      } finally {
        await a.disconnect();
      }
    },
    async tail(topic, count) {
      const groupId = `yolen-tail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const consumer = kafka.consumer({ groupId });
      await consumer.connect();
      try {
        await consumer.subscribe({ topic, fromBeginning: false });
        const messages: MqMessage[] = [];
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), TAIL_TIMEOUT_MS);
          void consumer
            .run({
              eachMessage: async ({ message }) => {
                const body = (message.value ?? Buffer.alloc(0)).toString('utf8');
                const headers: Record<string, string> = {};
                if (message.headers) {
                  for (const [k, v] of Object.entries(message.headers)) {
                    if (v !== null && v !== undefined) headers[k] = v.toString('utf8');
                  }
                }
                messages.push({
                  key: message.key?.toString('utf8'),
                  body,
                  format: detectFormat(body),
                  timestamp: message.timestamp ? Number(message.timestamp) : undefined,
                  headers: Object.keys(headers).length > 0 ? headers : undefined
                });
                if (messages.length >= count) {
                  clearTimeout(timer);
                  resolve();
                }
              }
            })
            .catch(() => resolve());
        });
        return messages;
      } finally {
        await consumer.disconnect();
      }
    },
    async publish(topic, body, headers, key) {
      const producer = kafka.producer();
      await producer.connect();
      try {
        await producer.send({
          topic,
          messages: [{ key, value: body, headers: headers ?? {} }]
        });
      } finally {
        await producer.disconnect();
      }
    }
  };
}
