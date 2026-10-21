import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { PortForwardHandle } from './portForward';

/**
 * 最小可用的 SOCKS5 服务（仅 CONNECT 命令、无认证），用于 SSH 动态转发（-D）。
 *
 * 为什么只实现 CONNECT：-D 的用途是「让浏览器/工具把流量丢进来，由 SSH 决定去哪」，
 * 客户端只会发 CONNECT；BIND 与 UDP ASSOCIATE 在开发场景几乎不用，实现它们只会扩大攻击面。
 * 因此收到其他命令一律明确拒绝，而不是假装支持。
 */

const SOCKS_VERSION = 0x05;
const AUTH_NONE = 0x00;
const CMD_CONNECT = 0x01;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;

/** 响应码 */
export const SOCKS5_SUCCEEDED = 0x00;
export const SOCKS5_GENERAL_FAILURE = 0x01;
export const SOCKS5_CMD_NOT_SUPPORTED = 0x07;
export const SOCKS5_ATYP_NOT_SUPPORTED = 0x08;

export interface SocksTarget {
  host: string;
  port: number;
}

export type Socks5ParseResult =
  /** 字节不足，需继续累积 */
  | { status: 'incomplete' }
  | { status: 'invalid'; reason: string; replyCode: number }
  | { status: 'request'; target: SocksTarget; consumed: number };

/**
 * 解析 SOCKS5 请求（纯函数，便于单测）。
 * `buf` 是从请求起始处开始的缓冲区；`consumed` 为本次消费的字节数，剩余字节应转发给目标。
 */
export function parseSocks5Request(buf: Buffer): Socks5ParseResult {
  if (buf.length < 4) return { status: 'incomplete' };
  if (buf[0] !== SOCKS_VERSION) {
    return { status: 'invalid', reason: '不支持的 SOCKS 版本', replyCode: SOCKS5_GENERAL_FAILURE };
  }
  if (buf[1] !== CMD_CONNECT) {
    return {
      status: 'invalid',
      reason: '仅支持 CONNECT 命令',
      replyCode: SOCKS5_CMD_NOT_SUPPORTED
    };
  }

  const atyp = buf[3];
  if (atyp === ATYP_IPV4) {
    if (buf.length < 10) return { status: 'incomplete' };
    const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
    return { status: 'request', target: { host, port: buf.readUInt16BE(8) }, consumed: 10 };
  }

  if (atyp === ATYP_DOMAIN) {
    if (buf.length < 5) return { status: 'incomplete' };
    const len = buf[4];
    if (len === 0) {
      return { status: 'invalid', reason: '域名长度为 0', replyCode: SOCKS5_ATYP_NOT_SUPPORTED };
    }
    if (buf.length < 5 + len + 2) return { status: 'incomplete' };
    const host = buf.subarray(5, 5 + len).toString('utf8');
    return {
      status: 'request',
      target: { host, port: buf.readUInt16BE(5 + len) },
      consumed: 5 + len + 2
    };
  }

  if (atyp === ATYP_IPV6) {
    if (buf.length < 22) return { status: 'incomplete' };
    const parts: string[] = [];
    for (let i = 0; i < 8; i += 1) parts.push(buf.readUInt16BE(4 + i * 2).toString(16));
    return {
      status: 'request',
      target: { host: parts.join(':'), port: buf.readUInt16BE(20) },
      consumed: 22
    };
  }

  return {
    status: 'invalid',
    reason: `不支持的地址类型：${atyp}`,
    replyCode: SOCKS5_ATYP_NOT_SUPPORTED
  };
}

/** 构造 SOCKS5 响应（固定用 IPv4 通配地址，客户端不依赖 BND.ADDR 的真实值） */
export function buildSocks5Reply(code: number): Buffer {
  return Buffer.from([SOCKS_VERSION, code, 0x00, ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}

/** 解析客户端问候中的认证方法列表；返回 null 表示数据不足 */
export function parseSocks5Greeting(buf: Buffer): { methods: number[]; consumed: number } | null {
  if (buf.length < 2) return null;
  const count = buf[1];
  if (buf.length < 2 + count) return null;
  return { methods: [...buf.subarray(2, 2 + count)], consumed: 2 + count };
}

export interface Socks5ServerOptions {
  /** 监听地址；默认 127.0.0.1。动态转发默认只对本机开放——对外开放等于提供匿名代理，风险极高 */
  bindHost?: string;
  /** 监听端口；0 = 系统分配 */
  bindPort?: number;
  /** 打开到目标的隧道流（由 SSH forwardOut 提供） */
  openStream: (host: string, port: number) => Promise<Duplex>;
}

/**
 * 启动 SOCKS5 代理服务。
 * 每个 CONNECT 请求都会经 `openStream` 建立隧道并把两端对接；
 * 已读入的「请求之后的多余字节」会原样写向目标，避免吞掉客户端紧跟的数据。
 */
export async function startSocks5Server(options: Socks5ServerOptions): Promise<PortForwardHandle> {
  const { bindHost = '127.0.0.1', bindPort = 0, openStream } = options;

  const active = new Set<net.Socket>();
  const remotes = new Set<Duplex>();
  let connections = 0;
  let closed = false;

  const server = net.createServer((socket) => {
    connections += 1;
    active.add(socket);
    socket.setNoDelay(true);

    let remote: Duplex | null = null;
    let disposed = false;
    let stage: 'greeting' | 'request' | 'piping' = 'greeting';
    let buffer = Buffer.alloc(0);

    // 握手空闲超时：只连接不发完整握手的半开连接（失控的本机进程）不能无限占用句柄
    const idleTimer = setTimeout(() => dispose(), 30_000);
    idleTimer.unref();

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(idleTimer);
      active.delete(socket);
      socket.destroy();
      if (remote) {
        remotes.delete(remote);
        remote.destroy();
      }
    };

    /** 拒绝路径：end 等拒绝帧 flush 后再销毁——destroy 会丢弃未写出的缓冲，客户端只能干等自己的超时 */
    const rejectWith = (reply: Buffer) => {
      socket.end(reply, () => dispose());
    };

    socket.on('error', dispose);
    socket.on('close', dispose);

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (stage === 'greeting') {
        const greeting = parseSocks5Greeting(buffer);
        if (!greeting) return;
        if (!greeting.methods.includes(AUTH_NONE)) {
          // 客户端不接受「无认证」：明确拒绝，不降级到其他方式
          rejectWith(Buffer.from([SOCKS_VERSION, 0xff]));
          return;
        }
        socket.write(Buffer.from([SOCKS_VERSION, AUTH_NONE]));
        buffer = buffer.subarray(greeting.consumed);
        stage = 'request';
      }

      if (stage !== 'request') return;

      const parsed = parseSocks5Request(buffer);
      if (parsed.status === 'incomplete') return;
      if (parsed.status === 'invalid') {
        rejectWith(buildSocks5Reply(parsed.replyCode));
        return;
      }

      // 请求之后可能已跟着业务数据，需一并转给目标
      const leftover = buffer.subarray(parsed.consumed);
      buffer = Buffer.alloc(0);
      stage = 'piping';
      socket.off('data', onData);
      clearTimeout(idleTimer); // 进入转发阶段：空闲超时不再适用（转发本身允许长时间空闲）

      void openStream(parsed.target.host, parsed.target.port)
        .then((stream) => {
          remote = stream;
          remotes.add(stream);
          if (disposed || socket.destroyed) {
            remotes.delete(stream);
            stream.destroy();
            return;
          }
          socket.write(buildSocks5Reply(SOCKS5_SUCCEEDED));
          if (leftover.length > 0) stream.write(leftover);
          stream.on('error', dispose);
          stream.on('close', dispose);
          socket.pipe(stream).pipe(socket);
        })
        .catch(() => {
          rejectWith(buildSocks5Reply(SOCKS5_GENERAL_FAILURE));
        });
    };

    socket.on('data', onData);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(bindPort, bindHost, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : bindPort;

  return {
    port,
    get connections() {
      return connections;
    },
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      for (const socket of active) socket.destroy();
      active.clear();
      for (const stream of remotes) stream.destroy();
      remotes.clear();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  };
}
