import type { MqConnectionConfig, MqMessage } from '@shared/types';
import { detectFormat, loadMqDriver, MQ_OP_TIMEOUT_MS, resolveSecret, TAIL_TIMEOUT_MS, type MqDriver } from './util';

/** stompit 最小类型（无官方类型包，结构类型足够；纯 TCP STOMP，兼容 ActiveMQ Classic 与 Artemis） */
interface StompitMessage extends NodeJS.ReadableStream {
  headers?: Record<string, string>;
  ack(): void;
}
interface StompitClient {
  subscribe(
    headers: { destination: string; ack?: string },
    callback: (err: Error | null, message: StompitMessage) => void
  ): { unsubscribe(): void };
  send(frame: { destination: string; headers?: Record<string, string> }, body?: string): void;
  disconnect(callback?: (err: Error | null) => void): void;
}
interface StompitModule {
  connect(
    options: {
      host: string;
      port: number;
      connectHeaders: Record<string, string>;
      ssl?: unknown;
      /** 连接/握手超时（stompit 默认无超时，网络黑洞会永久挂起） */
      connectTimeout?: number;
    },
    callback: (err: Error | null, client?: StompitClient) => void
  ): void;
}
// ── ActiveMQ Artemis（STOMP over TCP，stompit） ───────────────────────

export async function connectActiveMq(cfg: MqConnectionConfig): Promise<MqDriver> {
  const stompit = loadMqDriver('activemq') as StompitModule;
  const client = await new Promise<StompitClient>((resolve, reject) => {
    stompit.connect(
      {
        host: cfg.host,
        port: cfg.port,
        connectHeaders: {
          host: '/',
          login: cfg.user || 'artemis',
          passcode: resolveSecret(cfg.password || '') || 'artemis',
          'heart-beat': '5000,5000'
        },
        // 连接/握手超时：stompit 默认无超时，网络黑洞时永久挂起（配合 withMqTimeout 双保险）
        connectTimeout: MQ_OP_TIMEOUT_MS
      },
      (err, cl) => {
        if (err) reject(new Error(`连接失败：${err.message}`));
        else if (cl) resolve(cl);
        else reject(new Error('连接失败：未返回客户端'));
      }
    );
  });

  return {
    async close() {
      await new Promise<void>((resolve) => client.disconnect(() => resolve()));
    },
    async listDestinations() {
      // STOMP 协议无列表能力（Artemis 管理 API 为 Jolokia，路径/版本相关），降级为手工输入队列名
      return {
        destinations: [],
        error: 'STOMP 无法列出队列，请直接输入队列名进行收发'
      };
    },
    async tail(destination, count) {
      const messages: MqMessage[] = [];
      await new Promise<void>((resolve) => {
        // ack: 'client'：手动确认模式，预览语义下收到后不 ack 也不 nack，
        // 消息在取消订阅/会话结束时由 broker 重新入队，不真实消费（与 RabbitMQ 预览语义一致）
        const sub = client.subscribe({ destination, ack: 'client' }, (err, message) => {
          if (err || !message) return;
          const chunks: Buffer[] = [];
          message.on('data', (d: Buffer) => chunks.push(d));
          message.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(message.headers ?? {})) {
              if (k === 'destination' || k === 'message-id' || k === 'content-length') continue;
              headers[k] = String(v);
            }
            messages.push({
              body,
              format: detectFormat(body),
              headers: Object.keys(headers).length > 0 ? headers : undefined
            });
            if (messages.length >= count) {
              clearTimeout(timer);
              sub.unsubscribe();
              resolve();
            }
          });
        });
        // 超时兜底：无新消息时结束等待
        const timer = setTimeout(() => {
          sub.unsubscribe();
          resolve();
        }, TAIL_TIMEOUT_MS);
      });
      return messages;
    },
    async publish(destination, body, headers) {
      client.send({ destination, headers }, body);
    }
  };
}
