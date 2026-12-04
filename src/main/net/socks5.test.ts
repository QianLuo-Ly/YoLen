import { describe, expect, it } from 'vitest';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  buildSocks5Reply,
  parseSocks5Greeting,
  parseSocks5Request,
  startSocks5Server,
  SOCKS5_SUCCEEDED
} from './socks5';

/** 用 IP 形式构造 CONNECT 请求 */
function ipv4Request(host: number[], port: number): Buffer {
  const buf = Buffer.alloc(10);
  buf[0] = 0x05;
  buf[1] = 0x01;
  buf[2] = 0x00;
  buf[3] = 0x01;
  buf.set(host, 4);
  buf.writeUInt16BE(port, 8);
  return buf;
}

describe('parseSocks5Request', () => {
  it('解析 IPv4 目标', () => {
    expect(parseSocks5Request(ipv4Request([10, 0, 0, 5], 3306))).toEqual({
      status: 'request',
      target: { host: '10.0.0.5', port: 3306 },
      consumed: 10
    });
  });

  it('解析域名目标', () => {
    const host = Buffer.from('db.internal', 'utf8');
    const req = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
      host,
      Buffer.from([0x1f, 0x90]) // 8080
    ]);
    expect(parseSocks5Request(req)).toEqual({
      status: 'request',
      target: { host: 'db.internal', port: 8080 },
      consumed: 5 + host.length + 2
    });
  });

  it('解析 IPv6 目标', () => {
    const req = Buffer.alloc(22);
    req[0] = 0x05;
    req[1] = 0x01;
    req[3] = 0x04;
    req.writeUInt16BE(0x2001, 4);
    req.writeUInt16BE(0x0db8, 6);
    req.writeUInt16BE(0, 8);
    req.writeUInt16BE(0, 10);
    req.writeUInt16BE(0, 12);
    req.writeUInt16BE(0, 14);
    req.writeUInt16BE(0, 16);
    req.writeUInt16BE(1, 18);
    req.writeUInt16BE(443, 20);
    const parsed = parseSocks5Request(req);
    expect(parsed.status).toBe('request');
    if (parsed.status === 'request') {
      expect(parsed.target.port).toBe(443);
      expect(parsed.target.host).toContain('2001:db8');
    }
  });

  it('数据不足时返回 incomplete（分片到达要能续读）', () => {
    expect(parseSocks5Request(Buffer.from([0x05, 0x01]))).toEqual({ status: 'incomplete' });
    expect(parseSocks5Request(Buffer.from([0x05, 0x01, 0x00, 0x01, 127]))).toEqual({
      status: 'incomplete'
    });
  });

  it('拒绝非 CONNECT 命令', () => {
    const req = ipv4Request([1, 2, 3, 4], 80);
    req[1] = 0x02; // BIND
    const parsed = parseSocks5Request(req);
    expect(parsed.status).toBe('invalid');
  });

  it('拒绝不支持的地址类型', () => {
    const req = ipv4Request([1, 2, 3, 4], 80);
    req[3] = 0x09;
    const parsed = parseSocks5Request(req);
    expect(parsed.status).toBe('invalid');
  });

  it('拒绝 SOCKS 版本不符', () => {
    const req = ipv4Request([1, 2, 3, 4], 80);
    req[0] = 0x04;
    const parsed = parseSocks5Request(req);
    expect(parsed.status).toBe('invalid');
  });

  it('拒绝域名长度为 0', () => {
    const req = Buffer.from([0x05, 0x01, 0x00, 0x03, 0x00, 0x00, 0x50]);
    const parsed = parseSocks5Request(req);
    expect(parsed.status).toBe('invalid');
  });
});

describe('parseSocks5Greeting', () => {
  it('解析方法列表', () => {
    expect(parseSocks5Greeting(Buffer.from([0x05, 0x02, 0x00, 0x02]))).toEqual({
      methods: [0x00, 0x02],
      consumed: 4
    });
  });

  it('数据不足返回 null', () => {
    expect(parseSocks5Greeting(Buffer.from([0x05, 0x02, 0x00]))).toBeNull();
  });
});

describe('buildSocks5Reply', () => {
  it('构造 10 字节响应', () => {
    const reply = buildSocks5Reply(SOCKS5_SUCCEEDED);
    expect(reply.length).toBe(10);
    expect(reply[1]).toBe(SOCKS5_SUCCEEDED);
  });
});

/** 测试用回显服务 */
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

function tcpOpenStream(host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

/** 极简 SOCKS5 客户端：只做「无认证 + CONNECT + 域名地址」这一条路径 */
function socksConnect(socksPort: number, host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: socksPort }, () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    let stage: 0 | 1 = 0;
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) {
          reject(new Error('认证方法协商失败'));
          return;
        }
        buf = buf.subarray(2);
        stage = 1;
        const hostBuf = Buffer.from(host, 'utf8');
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(port);
        socket.write(
          Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf])
        );
      }
      if (stage === 1) {
        if (buf.length < 10) return;
        if (buf[1] !== 0x00) {
          reject(new Error('CONNECT 失败'));
          return;
        }
        const rest = buf.subarray(10);
        socket.off('data', onData);
        if (rest.length > 0) socket.unshift(rest);
        resolve(socket);
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
}

describe('startSocks5Server', () => {
  it('隧道建立前到达的数据不丢失（请求后紧接一个分片）', async () => {
    const echo = await listenEcho();
    // 故意延迟建隧道：制造「请求已解析、隧道尚未就绪」的窗口
    const socks = await startSocks5Server({
      openStream: (host, port) =>
        new Promise<Duplex>((resolve, reject) => {
          setTimeout(() => {
            tcpOpenStream(host, port).then(resolve, reject);
          }, 120);
        })
    });
    try {
      const received = await new Promise<string>((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port: socks.port }, () => {
          socket.write(Buffer.from([0x05, 0x01, 0x00]));
        });
        let stage: 0 | 1 = 0;
        let buf = Buffer.alloc(0);
        let out = '';
        // CONNECT 回复只消费一次：之后到达的全是回显数据
        let replyRead = false;
        const timer = setTimeout(() => reject(new Error('超时：分片被丢弃')), 3000);
        socket.on('data', (chunk: Buffer) => {
          if (stage === 0) {
            buf = Buffer.concat([buf, chunk]);
            if (buf.length < 2) return;
            buf = buf.subarray(2);
            stage = 1;
            const hostBuf = Buffer.from('127.0.0.1', 'utf8');
            const portBuf = Buffer.alloc(2);
            portBuf.writeUInt16BE(echo.port);
            socket.write(
              Buffer.concat([
                Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
                hostBuf,
                portBuf
              ])
            );
            // 请求发出后单独再发一个分片：此时服务端隧道还没建好
            setTimeout(() => socket.write('early-chunk'), 10);
            return;
          }
          buf = Buffer.concat([buf, chunk]);
          if (!replyRead) {
            if (buf.length < 10) return;
            buf = buf.subarray(10);
            replyRead = true;
          }
          out += buf.toString('utf8');
          buf = Buffer.alloc(0);
          if (out.length >= 'early-chunk'.length) {
            clearTimeout(timer);
            socket.destroy();
            resolve(out);
          }
        });
        socket.once('error', reject);
      });
      expect(received).toBe('early-chunk');
    } finally {
      await socks.close();
      await echo.close();
    }
  });

  it('问候 + 请求 + 大数据一次写出时不被握手长度上限误拒', async () => {
    const echo = await listenEcho();
    const socks = await startSocks5Server({ openStream: tcpOpenStream });
    try {
      const payload = 'x'.repeat(5000); // 超过握手阶段累积上限（4096）
      const received = await new Promise<string>((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port: socks.port }, () => {
          const hostBuf = Buffer.from('127.0.0.1', 'utf8');
          const portBuf = Buffer.alloc(2);
          portBuf.writeUInt16BE(echo.port);
          socket.write(
            Buffer.concat([
              Buffer.from([0x05, 0x01, 0x00]), // 问候
              Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), // 请求头
              hostBuf,
              portBuf,
              Buffer.from(payload, 'utf8') // 紧跟的业务数据
            ])
          );
        });
        let buf = Buffer.alloc(0);
        let replyRead = false;
        let out = '';
        const timer = setTimeout(() => reject(new Error('超时：一次写出的数据未被转发')), 3000);
        socket.on('data', (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (!replyRead) {
            // 问候回复 2 字节 + CONNECT 回复 10 字节，可能分批到达
            if (buf.length < 12) return;
            buf = buf.subarray(12);
            replyRead = true;
          }
          out += buf.toString('utf8');
          buf = Buffer.alloc(0);
          if (out.length >= payload.length) {
            clearTimeout(timer);
            socket.destroy();
            resolve(out);
          }
        });
        socket.once('error', reject);
      });
      expect(received).toBe(payload);
    } finally {
      await socks.close();
      await echo.close();
    }
  });

  it('完成握手并把流量转发到目标', async () => {
    const echo = await listenEcho();
    const socks = await startSocks5Server({ openStream: tcpOpenStream });
    try {
      const client = await socksConnect(socks.port, '127.0.0.1', echo.port);
      const received = await new Promise<string>((resolve) => {
        client.setEncoding('utf8');
        client.on('data', (chunk: string) => resolve(chunk));
        client.write('through-socks');
      });
      expect(received).toBe('through-socks');
      client.destroy();
    } finally {
      await socks.close();
      await echo.close();
    }
  });

  it('目标不可达时返回失败码而不是悬挂', async () => {
    const socks = await startSocks5Server({
      openStream: () => Promise.reject(new Error('隧道不可用'))
    });
    try {
      await expect(socksConnect(socks.port, 'example.invalid', 80)).rejects.toThrow();
    } finally {
      await socks.close();
    }
  });

  it('close 幂等', async () => {
    const socks = await startSocks5Server({ openStream: tcpOpenStream });
    await socks.close();
    await socks.close();
    expect(socks.port).toBeGreaterThan(0);
  });
});
