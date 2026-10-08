import net from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * 打开一条到指定目标的双工流。
 * 由具体通道实现提供（SSH 用 forwardOut），因此本模块不依赖任何具体协议。
 */
export type OpenTunnelStream = (host: string, port: number) => Promise<Duplex>;

export interface PortForwardOptions {
  /** 监听地址；默认 127.0.0.1（仅本机可访问，避免无意中把内网服务暴露到局域网） */
  bindHost?: string;
  /** 监听端口；0 = 由系统分配空闲端口 */
  bindPort?: number;
  targetHost: string;
  targetPort: number;
  openStream: OpenTunnelStream;
}

export interface PortForwardHandle {
  /** 实际监听端口（bindPort 为 0 时为系统分配值） */
  readonly port: number;
  /** 累计接受的连接数（运行期统计，非当前并发数） */
  readonly connections: number;
  /** 停止监听并断开全部活动连接；可重复调用 */
  close: () => Promise<void>;
}

/**
 * 本地端口转发：在本地监听一个端口，把每个进入的连接经 `openStream` 桥接到远端目标。
 *
 * **为什么抽成独立基础设施**：SSH 端口转发（-L）与数据库 SSH 隧道是同一个能力——
 * 二者都需要「本机监听 + 双向 pipe 到远端」。数据库侧更要靠它覆盖那些
 * 无法接收自定义 socket 的驱动（mongodb / oracledb / mssql），
 * 因此它是两个模块的共同底座，不归属于任何一方。
 */
export async function startLocalForward(options: PortForwardOptions): Promise<PortForwardHandle> {
  const { bindHost = '127.0.0.1', bindPort = 0, targetHost, targetPort, openStream } = options;

  /** 活动中的本地 socket（close 时统一断开，否则转发会留下悬挂连接） */
  const active = new Set<net.Socket>();
  /** 活动中的远端流：本地断开不会自动终止远端，必须单独跟踪并销毁 */
  const remotes = new Set<Duplex>();
  let connections = 0;
  let closed = false;

  const server = net.createServer((socket) => {
    connections += 1;
    active.add(socket);
    socket.setNoDelay(true);

    let remote: Duplex | null = null;
    let disposed = false;

    /** 任意一端结束/出错，都要把两端一起销毁——否则会留下半开连接与悬挂的远端流 */
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      active.delete(socket);
      socket.destroy();
      if (remote) {
        remotes.delete(remote);
        remote.destroy();
      }
    };

    socket.on('error', dispose);
    socket.on('close', dispose);

    void openStream(targetHost, targetPort)
      .then((stream) => {
        remote = stream;
        remotes.add(stream);
        // 建立流期间本地连接可能已断开（用户取消等），此时不能挂 pipe
        if (disposed || socket.destroyed) {
          remotes.delete(stream);
          stream.destroy();
          return;
        }
        stream.on('error', dispose);
        stream.on('close', dispose);
        socket.pipe(stream).pipe(socket);
      })
      .catch(dispose);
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
