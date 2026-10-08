import { describe, expect, it } from 'vitest';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { startLocalForward } from './portForward';

/** 测试用回显服务：收到什么原样回什么 */
function listenEcho(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.pipe(socket));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          })
      });
    });
  });
}

/** 用 TCP 直连模拟 openStream（与 SSH forwardOut 的契约一致：返回已连接的双工流） */
function tcpOpenStream(host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

/**
 * 经转发端口发一条消息并读回响应。
 * TCP 是字节流，一次 data 事件不保证是完整消息，因此按预期长度累积后再返回。
 */
function roundTrip(port: number, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(message));
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (received.length >= message.length) {
        socket.destroy();
        resolve(received);
      }
    });
    socket.once('error', reject);
  });
}

describe('startLocalForward', () => {
  it('把本地连接双向桥接到目标服务', async () => {
    const echo = await listenEcho();
    const forward = await startLocalForward({
      targetHost: '127.0.0.1',
      targetPort: echo.port,
      openStream: tcpOpenStream
    });
    try {
      expect(await roundTrip(forward.port, 'ping')).toBe('ping');
      // 多字节字符必须原样通过（pipe 走 buffer，不做逐块 utf8 解码）
      expect(await roundTrip(forward.port, '中文回显')).toBe('中文回显');
      expect(forward.connections).toBe(2);
    } finally {
      await forward.close();
      await echo.close();
    }
  });

  it('bindPort=0 时由系统分配可用端口', async () => {
    const echo = await listenEcho();
    const forward = await startLocalForward({
      targetHost: '127.0.0.1',
      targetPort: echo.port,
      openStream: tcpOpenStream
    });
    try {
      expect(forward.port).toBeGreaterThan(0);
    } finally {
      await forward.close();
      await echo.close();
    }
  });

  it('close 幂等，且停止后不再接受连接', async () => {
    const echo = await listenEcho();
    const forward = await startLocalForward({
      targetHost: '127.0.0.1',
      targetPort: echo.port,
      openStream: tcpOpenStream
    });
    const { port } = forward;
    await forward.close();
    await forward.close();
    await expect(roundTrip(port, 'x')).rejects.toThrow();
    await echo.close();
  });

  it('openStream 失败时销毁本地连接，不留下悬挂 socket', async () => {
    const forward = await startLocalForward({
      targetHost: '127.0.0.1',
      targetPort: 9,
      openStream: () => Promise.reject(new Error('隧道建立失败'))
    });
    try {
      await expect(roundTrip(forward.port, 'x')).rejects.toThrow();
    } finally {
      await forward.close();
    }
  });

  it('并发连接各自独立，互不影响', async () => {
    const echo = await listenEcho();
    const forward = await startLocalForward({
      targetHost: '127.0.0.1',
      targetPort: echo.port,
      openStream: tcpOpenStream
    });
    try {
      const results = await Promise.all([
        roundTrip(forward.port, 'a'),
        roundTrip(forward.port, 'bb'),
        roundTrip(forward.port, 'ccc')
      ]);
      expect(results).toEqual(['a', 'bb', 'ccc']);
      expect(forward.connections).toBe(3);
    } finally {
      await forward.close();
      await echo.close();
    }
  });
});
