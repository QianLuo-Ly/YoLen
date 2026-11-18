import type { Duplex } from 'node:stream';
// ssh2 仅在建立连接/测试连接时按需加载（lazyRequire），避免主进程启动时急切 require 重依赖；
// 类型仍静态导入（编译期擦除，无运行时代价）
import type { Client, ConnectConfig } from 'ssh2';
import { lazyRequire } from '../../../lazyRequire';
import { messageOf } from '@shared/utils';
import { IpcError } from '@shared/ipcError';
import {
  type SshConnectResult,
  type SshConnectionConfig,
  type SshHostKeyMismatch,
  type SshHostKeyPolicy,
  type SshKnownHosts
} from '@shared/types';
// 凭据解密实现在 secret.ts（与 db / mq 共用，含密文长度上限）：此前三份实现已出现漂移
import { resolveSecret } from '../../secret';
import { fingerprintOf, hostKeyId } from '../../security/sshFingerprint';
import { friendlySshError } from './errors';
import { loadKnownHosts, rememberHostKey } from './knownHosts';
import { withTimeout } from './runtime';
import type { SshEndpoint } from './validate';

/**
 * SSH 拨号：主机公钥校验（TOFU）、可选跳板机中转、并发连接请求的代际判定。
 * 这里只负责「把一条连接握起来」，连接建立之后的生命周期（登记 / 掉线 / 重连 / 回收）
 * 全在 lifecycle.ts——两者混在一起时，任何一处改动都要通读另一端。
 */

/** 主机公钥校验上下文（连接过程中收集结果，供调用方落盘 / 生成可操作错误） */
interface HostKeyCheck {
  /** 已记录指纹（首次信任时就地填入，避免同一次连接的多次校验重复落盘） */
  known: SshKnownHosts;
  /** 首次连接待落盘的指纹（连接成功后才写入）；经跳板机时跳板机与目标各一条，故用数组 */
  pending: { host: string; port: number; fingerprint: string }[];
  /** 指纹不一致详情（hostVerifier 拒绝后由调用方转成可操作错误） */
  mismatch: SshHostKeyMismatch | null;
}

/** 经跳板机连接时的结果（跳板机连接必须与目标连接同生共死：隧道依附其上） */
export interface SshDialResult {
  client: Client;
  jumpClient?: Client;
}

/** 建立 SSH 连接（promise 化：ready 成功 / error|timeout|close 失败） */
function dial(target: ConnectConfig): Promise<Client> {
  // 延迟加载 ssh2：首次连接/测试时才 require（Node 模块缓存保证只加载一次）
  const { Client } = lazyRequire<typeof import('ssh2')>('ssh2');
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.once('ready', () => resolve(client));
    client.once('error', (err) => {
      // 显式收尾：连接阶段报错后 socket 可能仍残留（防句柄/keepalive 泄漏）；
      // 错误消息统一经 friendlySshError 在调用侧翻译（握手超时/认证失败/网络错误等）
      client.end();
      reject(err instanceof Error ? err : new Error(messageOf(err)));
    });
    // readyTimeout 超时只触发 timeout 事件（不触发 error），补监听防 promise 永久 pending
    client.once('timeout', () => {
      client.end();
      reject(new IpcError('timeout', 'SSH 连接超时'));
    });
    client.once('close', () => reject(new Error('SSH 连接已关闭')));
    client.connect(target);
  });
}

/**
 * 主机公钥校验器（TOFU：首次使用即信任，之后必须一致）。
 *
 * 实现要点：**不设置 hostHash**——一旦设置，ssh2 会把 hash 的 hex 字符串（而非原始公钥）
 * 传给 hostVerifier，指纹格式就不再由本项目掌握（与 known_hosts / ssh-keygen 无法对齐）；
 * 这里直接接收 pubkey Buffer 自算 SHA256。
 */
function hostVerifierFor(
  endpoint: SshEndpoint,
  policy: SshHostKeyPolicy,
  check: HostKeyCheck
): ((key: Buffer) => boolean) | undefined {
  if (policy === 'off') return undefined;
  const id = hostKeyId(endpoint.host, endpoint.port);
  return (key: Buffer): boolean => {
    const actual = fingerprintOf(key);
    const knownFp = check.known[id];
    if (!knownFp) {
      // 首次连接：TOFU 信任（连接成功后落盘）
      check.known[id] = actual;
      check.pending.push({ host: endpoint.host, port: endpoint.port, fingerprint: actual });
      return true;
    }
    if (knownFp === actual) return true;
    // 指纹变化：拒绝连接且**不自动更新**记录——必须由用户核对后显式信任
    check.mismatch = { host: endpoint.host, port: endpoint.port, known: knownFp, actual };
    return false;
  };
}

/** 单端连接（组装参数 + 解密凭据 + 主机公钥校验）；sock 存在时经隧道连接 */
function connectEndpoint(
  endpoint: SshEndpoint,
  policy: SshHostKeyPolicy,
  check: HostKeyCheck,
  sock?: unknown
): Promise<Client> {
  const target: ConnectConfig = {
    host: endpoint.host,
    port: endpoint.port,
    username: endpoint.user,
    readyTimeout: 15_000,
    keepaliveInterval: 10_000
  };
  // 经隧道连接时不直连主机，改由跳板机转发（保持 host/port 用于握手与指纹校验）
  if (sock) target.sock = sock as ConnectConfig['sock'];
  // 凭据在主进程内解密（渲染层仅传 enc: 密文，防 XSS 窃取明文口令/私钥）
  if (endpoint.authType === 'privateKey') {
    // 私钥模式但私钥为空（ssh_config 导入的条目正是空私钥）：显式报错，
    // 而不是静默落到空密码认证——那只会表现为一句无定位的「认证失败」
    if (!endpoint.privateKey.trim()) {
      throw new Error('私钥未填写：请在连接配置中填写私钥内容，或改用密码认证');
    }
    target.privateKey = resolveSecret(endpoint.privateKey);
    if (endpoint.password) target.passphrase = resolveSecret(endpoint.password);
  } else {
    target.password = resolveSecret(endpoint.password);
  }
  const verifier = hostVerifierFor(endpoint, policy, check);
  if (verifier) target.hostVerifier = verifier;
  return dial(target);
}

/** 在已建立的 SSH 连接上打开到 host:port 的隧道流（跳板机与数据库隧道共用同一原语） */
export function openJumpTunnel(jump: Client, host: string, port: number): Promise<Duplex> {
  return withTimeout(
    () =>
      new Promise<Duplex>((resolve, reject) => {
        // srcIP/srcPort 是 SSH 协议要求的形式参数（跳板机据此向目标建直连通道），0 = 任意端口
        jump.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
          if (err) return reject(err);
          resolve(stream);
        });
      }),
    '跳板机隧道建立'
  );
}

/**
 * 建立 SSH 连接（含可选的跳板机中转与主机公钥校验）。
 * 跳板机流程：连堡垒机 → forwardOut 得到隧道流 → 目标连接以该流为 sock（主机名/端口不变，
 * 故指纹按目标主机记录，与直连时的记录一致）。
 */
export async function connectClient(config: SshConnectionConfig): Promise<SshDialResult> {
  const policy = config.hostKeyPolicy ?? 'accept-new';
  const check: HostKeyCheck = { known: await loadKnownHosts(), pending: [], mismatch: null };
  let jumpClient: Client | undefined;
  try {
    let sock: unknown;
    if (config.jump) {
      jumpClient = await connectEndpoint(config.jump, policy, check);
      sock = await openJumpTunnel(jumpClient, config.host, config.port);
    }
    const client = await connectEndpoint(config, policy, check, sock);
    // TOFU：连接成功后才落盘首次记录（连接失败不写，避免把错误/不可达主机的指纹固化）。
    // 跳板机与目标各自首次信任时都会入 pending，必须全部落盘——单槽位覆盖会让跳板机
    // 指纹永不记录，下次连接仍按首次信任，中间人攻击无法被指纹变化检出。
    for (const { host, port, fingerprint } of check.pending) {
      await rememberHostKey(host, port, fingerprint).catch((error: unknown) => {
        // 记录失败不影响本次连接（下次仍按首次处理），但必须留痕便于排查
        console.error('[ssh] 主机指纹记录失败:', messageOf(error));
      });
    }
    return { client, jumpClient };
  } catch (error) {
    jumpClient?.end();
    // 指纹不一致优先报具体原因：ssh2 原生的 Host verification failed 无法指导用户下一步
    if (check.mismatch) throw new HostKeyMismatchError(check.mismatch);
    throw error;
  }
}

/** 指纹不一致的用户可操作提示（带双方指纹，便于与服务提供方核对） */
function hostKeyMismatchMessage(mismatch: SshHostKeyMismatch): string {
  return (
    `主机 ${mismatch.host}:${mismatch.port} 的公钥指纹与上次连接不一致。` +
    `已记录：${mismatch.known}；本次：${mismatch.actual}。` +
    '服务器重装或更换密钥会造成此提示，但也可能是中间人攻击——请与服务提供方核对指纹后再决定是否信任。'
  );
}

/** 主机指纹不一致错误：携带结构化信息，供 IPC 层记录并支持「信任新指纹」交互 */
class HostKeyMismatchError extends Error {
  constructor(readonly detail: SshHostKeyMismatch) {
    super(hostKeyMismatchMessage(detail));
    this.name = 'HostKeyMismatchError';
  }
}

/**
 * 最近一次因指纹不一致被拒绝的连接（connId → 详情）。
 * 「信任新指纹」需要知道用户此刻看到的究竟是哪一对指纹——让渲染层回传指纹字符串
 * 等于把「信任哪个」的决定权交给渲染层，这里只按连接 id 取主进程自己记下的那次。
 */
const hostKeyMismatches = new Map<string, SshHostKeyMismatch>();

/** 取某连接上次被拒绝的指纹详情（「信任新指纹」只接受主进程自己记下的那一次） */
export function hostKeyMismatchOf(connId: string): SshHostKeyMismatch | undefined {
  return hostKeyMismatches.get(connId);
}

/** 清掉某连接的指纹不一致记录（连接/测试成功后调用；该记录没有继续保留的意义） */
export function clearHostKeyMismatch(connId: string): void {
  hostKeyMismatches.delete(connId);
}

/** 连接失败的统一处理：指纹不一致时记录详情（供「信任新指纹」）并返回完整提示 */
export function connectFailure(connId: string, error: unknown): SshConnectResult {
  if (error instanceof HostKeyMismatchError) {
    hostKeyMismatches.set(connId, error.detail);
    // 指纹提示需要完整展示双方指纹，不能走 120 字符截断的通用脱敏
    return { ok: false, error: error.message, hostKeyMismatch: error.detail };
  }
  hostKeyMismatches.delete(connId);
  return { ok: false, error: friendlySshError(error) };
}

/**
 * 连接代际计数：并发同 id 的 SSH_CONNECT 后发者覆盖先发者（先发者建立完成后显式关闭，
 * 防孤儿连接 + keepalive 泄漏）。
 *
 * 注意：这些计数**不随连接销毁而清除**。代际号要用来判定「本次握手是否已被更新的请求取代」，
 * 而 destroyConnection 是 SSH_CONNECT 自己会调用的（覆盖同 id 旧连接），若销毁时顺手清表，
 * 刚取到的号会被自己清掉，后续判定必然不等 —— 结果是握手成功的连接被误判为「已被取代」而丢弃。
 * 表内每项只是一个整数、键为连接 id，规模与连接表同阶，无需刻意回收。
 */
const connectGenerations = new Map<string, number>();

/** 取新一代代际号（每次 SSH_CONNECT 入口调用一次） */
export function nextConnectGeneration(connId: string): number {
  const generation = (connectGenerations.get(connId) ?? 0) + 1;
  connectGenerations.set(connId, generation);
  return generation;
}

/** 本次握手是否仍是最新一次连接请求（否则调用方必须显式关掉刚建立的连接） */
export function isLatestConnectGeneration(connId: string, generation: number): boolean {
  return connectGenerations.get(connId) === generation;
}
