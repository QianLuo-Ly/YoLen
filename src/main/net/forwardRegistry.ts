import type { Duplex } from 'node:stream';

/**
 * SSH 隧道提供者：在指定 SSH 连接上打开一条到目标地址的双工流。
 */
export interface SshTunnelProvider {
  /** 该 SSH 连接当前是否可用于建隧道（未连接返回 false，消费方据此给出可读提示） */
  isConnected: (connId: string) => boolean;
  /** 在 connId 上打开到 host:port 的隧道流 */
  openStream: (connId: string, host: string, port: number) => Promise<Duplex>;
}

let provider: SshTunnelProvider | null = null;

/**
 * SSH 隧道能力注册表（依赖倒置）。
 *
 * **为什么需要它**：数据库模块要复用用户已建立的 SSH 连接做隧道，但按项目约定
 * 「模块间不得互相 import 内部实现」。若 db 直接 import ssh handler 的连接表，
 * 两个模块就耦死了（ssh 重构会连带打挂数据库）。
 *
 * 因此把「打开隧道流」抽象成一个能力接口：
 * —— ssh 侧在初始化时注册实现，db 侧只依赖本注册表（而非 ssh 模块）。
 * 双方都只依赖这层抽象，符合依赖倒置；未注册时消费方优雅降级为「隧道不可用」。
 */
export function registerSshTunnelProvider(next: SshTunnelProvider): void {
  provider = next;
}

/** 取当前 SSH 隧道提供者；SSH 模块尚未加载时为 null */
export function getSshTunnelProvider(): SshTunnelProvider | null {
  return provider;
}
