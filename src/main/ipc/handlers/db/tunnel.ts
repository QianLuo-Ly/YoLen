import { dbKindMeta, type DbConnectionConfig } from '@shared/types';
import { getSshTunnelProvider } from '../../../net/forwardRegistry';
import { startLocalForward } from '../../../net/portForward';

/**
 * 数据库 SSH 隧道接入（统一在 createConnection 入口拦截，覆盖全部 9 个驱动）。
 *
 * **为什么不逐驱动改连接代码**：mongodb / oracledb / mssql 的驱动不支持传入自定义 socket，
 * 无法让驱动直接复用 SSH 通道；而「本机监听 + 双向 pipe 到远端」得到的 127.0.0.1:port
 * 对所有驱动都是透明可用的。因此把隧道收敛到建连入口一处：改写 config 的 host/port
 * 为本地转发地址后再交给原有驱动分发，mysql2 / pg 虽支持直传 stream，也走同一路径以减少分支。
 */

/** 应用隧道后的结果：改写后的配置 + 关闭句柄（未建隧道时为 undefined） */
export interface SshTunneledConfig {
  /** 供驱动使用的配置（设置 sshConnId 时 host/port 已改写为 127.0.0.1 / 本地转发端口） */
  config: DbConnectionConfig;
  /** 本次使用的 SSH 连接 id（未使用隧道时为空串） */
  sshConnId: string;
  /** 关闭隧道（幂等）；未建立隧道时为 undefined */
  close?: () => Promise<void>;
}

/**
 * 若配置指定了 sshConnId，则在本机建立到真实 host:port 的转发，返回改写后的配置。
 *
 * 取舍说明（同一 SSH 连接上多个库连接）：
 * 这里**不做跨连接复用**——每个库连接各自起一条本地转发。原因是复用需要按
 * (sshConnId,targetHost,targetPort) 维护引用计数并在所有持有者释放后回收，
 * 生命周期管理显著复杂化，而隧道的收益（省一次监听）远小于出错风险（提前关闭导致他连接中断）。
 * 每个 ActiveConnection 独占自己的隧道句柄，随连接关闭而关闭，语义最简单也最不易泄漏。
 *
 * 不静默降级：未注册 SSH 提供者或目标 SSH 未连接时抛可操作的中文错误，
 * 绝不退回直连——否则会出现「以为走了隧道其实没有」的安全假象。
 */
export async function applySshTunnel(config: DbConnectionConfig): Promise<SshTunneledConfig> {
  const sshConnId = config.sshConnId?.trim() ?? '';
  // 未选择隧道，或文件型数据库（SQLite 无 host/port 概念）：行为完全不变
  if (!sshConnId || dbKindMeta(config.kind).fileBased) {
    return { config, sshConnId: '' };
  }
  const provider = getSshTunnelProvider();
  if (!provider) {
    throw new Error('SSH 隧道不可用：请先在终端模块建立 SSH 连接后重试');
  }
  if (!provider.isConnected(sshConnId)) {
    throw new Error('所选 SSH 连接未建立，请先在终端模块连接该主机');
  }
  const forward = await startLocalForward({
    targetHost: config.host,
    targetPort: config.port,
    openStream: (host, port) => provider.openStream(sshConnId, host, port)
  });
  return {
    config: { ...config, host: '127.0.0.1', port: forward.port },
    sshConnId,
    close: () => forward.close()
  };
}
