import { dialog, ipcMain, type WebContents } from 'electron';
import { basename } from 'path';
import { StringDecoder } from 'string_decoder';
import type { Duplex } from 'node:stream';
// ssh2 仅在建立连接/测试连接时按需加载（lazyRequire），避免主进程启动时急切 require 重依赖；
// 类型仍静态导入（编译期擦除，无运行时代价）
import type { Client, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import { lazyRequire } from '../../../lazyRequire';
import { DEFAULT_BACKOFF, totalWaitMs } from '../../../net/backoff';
import { createReconnector, type ReconnectController } from '../../../net/reconnectScheduler';
import { registerSshTunnelProvider } from '../../../net/forwardRegistry';
import { joinRemotePath, messageOf } from '@shared/utils';
import { isTrustedSender } from '../../trust';
import { onRendererContextLost, registerQuitCleanup, broadcastToAll } from '../../lifecycle';
// 凭据解密实现在 secret.ts（与 db / mq 共用，含密文长度上限）：此前三份实现已出现漂移
import { resolveSecret } from '../../secret';
import {
  MAX_FIELD_LEN,
  isValidConnId,
  isValidRemotePath,
  isValidSshConfig,
  type SshEndpoint
} from './validate';
import { friendlySftpError, friendlySshError } from './errors';
import {
  closeForwardsOf,
  listForwards,
  startForward,
  stopForward,
  validateForwardRule
} from './forward';
import { fingerprintOf, hostKeyId } from '../../sshFingerprint';
import { forgetHostKey, listKnownHosts, loadKnownHosts, rememberHostKey } from './knownHosts';
import {
  IpcChannels,
  type SftpProgress,
  type SshConnectResult,
  type SshConnectionConfig,
  type SshEvent,
  type SshForwardResult,
  type SshForwardRule,
  type SshForwardStatus,
  type SshHostKeyMismatch,
  type SshHostKeyPolicy,
  type SshKnownHosts,
  type SshReconnectState,
  type SftpItem,
  type SftpResult
} from '@shared/types';

/** 活动 SSH 连接（client + 惰性 shell/sftp，按连接 id 管理） */
interface ActiveSsh {
  client: Client;
  /** 跳板机连接（经堡垒机中转时存在）：隧道依附其上，必须与目标连接一同关闭 */
  jumpClient?: Client;
  shell?: ClientChannel;
  sftp?: SFTPWrapper;
  /** SFTP 通道建立中（并发操作共用同一次建立，避免重复开通道） */
  sftpPromise?: Promise<SFTPWrapper>;
  /** 发起该连接的窗口（窗口销毁时清理连接，断线时也据此推送事件） */
  target: WebContents;
  /** 建立本连接所用的原始配置：自动重连需以同一份配置重新握手（含跳板机与凭据密文） */
  config: SshConnectionConfig;
  /**
   * 用户主动断开标志。destroyConnection 会同步摘除连接表条目，因此 close 回调本身
   * 已能区分「谁断的」；这里额外留一个显式标志，让「不重连」的判定不依赖
   * 「条目是否恰好还在表里」这一偶然事实，后续重构不会被误伤。
   */
  userClosed: boolean;
}

/**
 * 自动重连状态（连接断开后存在，重连成功或放弃时移除）。
 *
 * 刻意与该连接在 connections 中的条目分离：「在 connections 里 = 真的连着」是
 * 全模块依赖的不变量——数据库隧道注册表正是用 connections.has() 判断某 SSH 连接
 * 可否承载隧道。若重连等待期仍把死连接留在表里，数据库会在死连接上开隧道并永久挂起。
 */
type SshReconnector = ReconnectController;

const connections = new Map<string, ActiveSsh>();
/** connId → 进行中的自动重连控制器（与 connections 互补，二者不会同时存在同一条目） */
const reconnectors = new Map<string, SshReconnector>();
/**
 * connId → 等待重连的连接所归属的窗口。
 * 单独记一份的原因：断线等待重连的连接**不在 connections 里**，因此窗口销毁与退出清理这两个
 * 按 connections 遍历的钩子都会漏掉它——定时器会在窗口早已销毁后继续重试，一旦成功就挂上
 * 一个无人接管的 SSH 连接（keepalive 常驻，且没有任何入口能关掉它）。
 */
const reconnectTargets = new Map<string, WebContents>();

/** 连接代际计数：并发同 id 的 SSH_CONNECT 后发者覆盖先发者（先发者显式关闭防孤儿连接/keepalive 泄漏） */
const connectGenerations = new Map<string, number>();
/** 各连接最近一次 SFTP 进度上报时间戳（节流 ≤10 次/秒，fastPut/fastGet 每块触发一次 step 会洪泛 IPC） */
const progressLastEmitAt = new Map<string, number>();

/** SFTP 进度上报最小间隔（100ms → ≤10 次/秒/连接） */
const PROGRESS_MIN_INTERVAL_MS = 100;
/** SSH 命令长度上限（AGENTS.md §5.2：命令 4KB） */
const MAX_CMD_LEN = 4096;
/** SSH_EXEC 单次输出累计上限（超出即截断并销毁流） */
const MAX_EXEC_OUTPUT_LEN = 1024 * 1024;
/** 文本文件读写大小上限（与 READ_TEXT 截断阈值一致） */
const MAX_TEXT_FILE_LEN = 2 * 1024 * 1024;
/** 单次 shell 输入长度上限（AGENTS.md §5.2：普通 1MB，容纳超大粘贴，防无界数据灌入） */
const MAX_SHELL_INPUT_LEN = 1024 * 1024;
/** 单操作「无活动超时」（毫秒）：SFTP/exec/shell 建立等持续无响应时防 UI 无限 busy
 *  （对齐 db 查询 30s 上限）。有数据/进度到达即重置计时（慢速但正常推进的传输不被误杀）；
 *  超时只保证响应不无限等待，底层挂起的通道由连接关闭/keepalive 兜底清理。 */
const OP_TIMEOUT_MS = 30_000;

/**
 * 给 promise 加「无活动超时」：build 接收 notifyActivity，调用方在有数据/进度到达时调用
 * （如 fastPut step、流 data），重置计时；到期 reject 友好错误。onTimeout 用于主动清理
 * （如销毁流）。底层操作超时后仍可能挂起，由连接销毁（destroyConnection）统一收尾。
 */
function withTimeout<T>(
  build: (notifyActivity: () => void) => Promise<T>,
  what: string,
  onTimeout?: () => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        onTimeout?.();
        reject(
          new Error(`${what}超时（${OP_TIMEOUT_MS / 1000} 秒无响应），请检查网络或服务器状态`)
        );
      }, OP_TIMEOUT_MS);
    };
    arm();
    let promise: Promise<T>;
    try {
      promise = build(arm);
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/** 向发起窗口推送 SSH 会话事件 */
function emit(target: WebContents, connId: string, type: SshEvent['type'], data?: string): void {
  if (target.isDestroyed()) return;
  target.send(IpcChannels.SSH_EVENT, { connId, type, data, time: Date.now() } satisfies SshEvent);
}

/** 广播「已建立连接池」变化到渲染层（连接建立/断开/掉线后调用；负载为当前在线连接 id 列表）。
 *  多会话场景下多个连接可同时在线，侧栏状态点与标签页状态据此实时同步（镜像 db 模块模式）。 */
function broadcastConnectedIds(): void {
  broadcastToAll(IpcChannels.SSH_CONNECTED_CHANGED, [...connections.keys()]);
}

/** SSH 端点 / 连接配置校验：定义与实现在 sshValidate.ts（纯函数，无 electron 依赖，可单测） */

/**
 * 上报 SFTP 传输进度：节流到 ≤10 次/秒/连接（fastPut/fastGet 每块触发一次 step，直接发会洪泛 IPC）；
 * force=true 用于传输完成后补发收尾帧，保证最后 100% 必达（被节流窗口吞掉也不会丢）。
 */
function reportProgress(
  target: WebContents | undefined,
  connId: string,
  progress: SftpProgress,
  force = false
): void {
  if (!target || target.isDestroyed()) return;
  const now = Date.now();
  if (!force && now - (progressLastEmitAt.get(connId) ?? 0) < PROGRESS_MIN_INTERVAL_MS) return;
  progressLastEmitAt.set(connId, now);
  emit(target, connId, 'sftp-progress', JSON.stringify(progress));
}

/** 主机公钥校验上下文（连接过程中收集结果，供调用方落盘 / 生成可操作错误） */
interface HostKeyCheck {
  /** 已记录指纹（首次信任时就地填入，避免同一次连接的多次校验重复落盘） */
  known: SshKnownHosts;
  /** 首次连接待落盘的指纹（连接成功后才写入） */
  pending: { host: string; port: number; fingerprint: string } | null;
  /** 指纹不一致详情（hostVerifier 拒绝后由调用方转成可操作错误） */
  mismatch: SshHostKeyMismatch | null;
}

/** 经跳板机连接时的结果（跳板机连接必须与目标连接同生共死：隧道依附其上） */
interface SshDialResult {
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
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    // readyTimeout 超时只触发 timeout 事件（不触发 error），补监听防 promise 永久 pending
    client.once('timeout', () => {
      client.end();
      reject(new Error('SSH 连接超时'));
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
      check.pending = { host: endpoint.host, port: endpoint.port, fingerprint: actual };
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
  if (endpoint.authType === 'privateKey' && endpoint.privateKey.trim()) {
    target.privateKey = resolveSecret(endpoint.privateKey);
    if (endpoint.password) target.passphrase = resolveSecret(endpoint.password);
  } else {
    target.password = resolveSecret(endpoint.password);
  }
  const verifier = hostVerifierFor(endpoint, policy, check);
  if (verifier) target.hostVerifier = verifier;
  return dial(target);
}

/** 经跳板机打开到目标主机的隧道（forwardOut 的双向流直接作为目标连接的 socket） */
/** 在已建立的 SSH 连接上打开到 host:port 的隧道流（跳板机与数据库隧道共用同一原语） */
function openJumpTunnel(jump: Client, host: string, port: number): Promise<Duplex> {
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
async function connectClient(config: SshConnectionConfig): Promise<SshDialResult> {
  const policy = config.hostKeyPolicy ?? 'accept-new';
  const check: HostKeyCheck = { known: await loadKnownHosts(), pending: null, mismatch: null };
  let jumpClient: Client | undefined;
  try {
    let sock: unknown;
    if (config.jump) {
      jumpClient = await connectEndpoint(config.jump, policy, check);
      sock = await openJumpTunnel(jumpClient, config.host, config.port);
    }
    const client = await connectEndpoint(config, policy, check, sock);
    // TOFU：连接成功后才落盘首次记录（连接失败不写，避免把错误/不可达主机的指纹固化）
    if (check.pending) {
      const { host, port, fingerprint } = check.pending;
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

/** 连接失败的统一处理：指纹不一致时记录详情（供「信任新指纹」）并返回完整提示 */
function connectFailure(connId: string, error: unknown): SshConnectResult {
  if (error instanceof HostKeyMismatchError) {
    hostKeyMismatches.set(connId, error.detail);
    // 指纹提示需要完整展示双方指纹，不能走 120 字符截断的通用脱敏
    return { ok: false, error: error.message, hostKeyMismatch: error.detail };
  }
  hostKeyMismatches.delete(connId);
  return { ok: false, error: friendlySshError(error) };
}

/** 销毁连接（含 shell / sftp / client / 跳板机连接） */
function destroyConnection(connId: string): void {
  // 转发独立于连接条目存在（连接可能已从表中移除），因此先无条件回收，避免残留监听端口
  void closeForwardsOf(connId);
  // 等待重连的连接也要一并取消：否则「用户点了断开」之后定时器仍会把它重新拉起来
  cancelAutoReconnect(connId);
  const active = connections.get(connId);
  if (!active) return;
  active.userClosed = true;
  // 先摘除 shell 监听再销毁：避免销毁瞬间旧 shell 的 close/error 事件误推「已断开」/错误
  active.shell?.removeAllListeners();
  try {
    active.shell?.destroy();
  } catch {
    /* 忽略关闭异常 */
  }
  try {
    active.sftp?.end();
  } catch {
    /* 忽略关闭异常 */
  }
  try {
    active.client.end();
  } catch {
    /* 忽略关闭异常 */
  }
  // 跳板机连接不会随目标连接自动结束（隧道流依附其上），必须显式关闭，
  // 否则堡垒机上会持续累积孤儿会话
  try {
    active.jumpClient?.end();
  } catch {
    /* 忽略关闭异常 */
  }
  connections.delete(connId);
  progressLastEmitAt.delete(connId);
  connectGenerations.delete(connId);
}

/**
 * 取消进行中的自动重连（幂等）：用户主动断开、窗口销毁、应用退出、被新连接取代时调用。
 * 控制器自身的 cancel 已幂等（成功/放弃后内部已停止），因此成功与放弃的回调里也直接复用它，
 * 保证「控制器」与「归属窗口」两张表始终同生同灭。
 */
function cancelAutoReconnect(connId: string): void {
  reconnectors.get(connId)?.cancel();
  reconnectors.delete(connId);
  reconnectTargets.delete(connId);
}

/**
 * 连接意外断开后启动自动重连：指数退避 2s→4s→8s→16s→30s（封顶），连续 5 次失败放弃。
 *
 * 退避曲线、竞态守卫、取消语义都交给 net/reconnectScheduler（有独立单测）；
 * 这里只负责把它的回调翻译成 SSH 会话事件与连接表变更。
 */
function startAutoReconnect(
  connId: string,
  config: SshConnectionConfig,
  target: WebContents
): void {
  cancelAutoReconnect(connId);
  const controller = createReconnector<{ client: Client; jumpClient?: Client }>({
    // 用同一份配置重新握手（含跳板机与凭据密文，密文解密仍在 connectClient 内统一完成）
    connect: () => connectClient(config),
    // 竞态守卫：等待/握手期间用户可能已手动连上，此时本次重连作废，不得顶掉用户的连接
    hasLiveConnection: () => connections.has(connId),
    discard: ({ client, jumpClient }) => {
      client.end();
      jumpClient?.end();
    },
    events: {
      scheduled: (attempt, delayMs) => {
        // 先告知再等待：用户看到「第 N 次重连尝试，X 秒后重试」而不是无声假死。
        // 放弃重连不用本事件的字段表达，而是下面独立的 'reconnect-failed'
        // —— 同一件事只用一种事件表达，渲染层无需在两个事件之间做二选一
        emit(
          target,
          connId,
          'reconnecting',
          JSON.stringify({ attempt, delayMs } satisfies SshReconnectState)
        );
      },
      succeeded: ({ client, jumpClient }) => {
        cancelAutoReconnect(connId);
        // 与首次连接共用同一份收尾实现（挂监听 + 登记连接表）
        attachConnection(connId, client, jumpClient, config, target);
        broadcastConnectedIds();
        // shell / sftp / 转发都随旧连接失效；这里只报「链路已恢复」，
        // 由渲染层按需重启 shell（转发不自动重启，避免在用户不知情时重新占用监听端口）
        emit(target, connId, 'reconnected', '连接已自动恢复，正在重启终端会话');
      },
      gaveUp: () => {
        cancelAutoReconnect(connId);
        const waited = Math.round(totalWaitMs(DEFAULT_BACKOFF) / 1000);
        emit(
          target,
          connId,
          'reconnect-failed',
          `自动重连已连续失败 ${DEFAULT_BACKOFF.maxAttempts} 次（约 ${waited} 秒），已停止重试，请手动重连`
        );
      }
    }
  });
  reconnectors.set(connId, controller);
  reconnectTargets.set(connId, target);
  controller.start();
}

/**
 * 把已握手成功的 client 挂上生命周期监听并登记到连接表。
 * 首次连接与自动重连成功后都走这里——两者的收尾逻辑（清理 shell/sftp、回收转发、
 * 广播在线列表、推送事件）必须完全一致，各写一份必然漂移（AGENTS.md §5.6）。
 */
function attachConnection(
  connId: string,
  client: Client,
  jumpClient: Client | undefined,
  config: SshConnectionConfig,
  target: WebContents
): ActiveSsh {
  const entry: ActiveSsh = { client, jumpClient, target, config, userClosed: false };

  client.on('close', () => {
    // 已被更新的同名连接替换（旧 client 的 close 迟到）时不得收尾，否则会误删新连接条目
    if (connections.get(connId)?.client !== client) return;
    connections.delete(connId);
    progressLastEmitAt.delete(connId);
    // shell / sftp 随底层连接一起失效：摘除引用，避免后续操作写到已死通道上
    entry.shell?.removeAllListeners();
    entry.shell = undefined;
    entry.sftp = undefined;
    entry.sftpPromise = undefined;
    // 转发依附于这条连接，端口监听必须随之回收，否则会留下「指向死连接的监听端口」
    void closeForwardsOf(connId);
    // 跳板机连接不随目标连接自动关闭（隧道流依附其上），必须显式释放
    try {
      entry.jumpClient?.end();
    } catch {
      /* 忽略关闭异常 */
    }
    broadcastConnectedIds();

    // 用户主动断开 / 显式关闭了自动重连：按「已断开」收尾，推送事件让会话视图给出手动重连入口
    if (entry.userClosed || entry.config.autoReconnect === false) {
      emit(target, connId, 'exit', '连接已断开');
      return;
    }
    startAutoReconnect(connId, config, target);
  });

  // ready 之后的运行时错误（如网络断开）由 close 收尾清理
  client.on('error', () => {
    /* 忽略，close 事件负责清理 */
  });

  connections.set(connId, entry);
  return entry;
}

/** 获取（惰性建立）SFTP 通道；并发操作共用同一次建立（缓存 in-flight promise，
 *  避免每次操作各自开一条 sftp 通道；失败清缓存，下次操作可重试） */
function getSftp(active: ActiveSsh): Promise<SFTPWrapper> {
  if (active.sftp) return Promise.resolve(active.sftp);
  if (!active.sftpPromise) {
    active.sftpPromise = withTimeout(
      () =>
        new Promise<SFTPWrapper>((resolve, reject) => {
          active.client.sftp((err, sftp) => {
            if (err) return reject(err);
            active.sftp = sftp;
            resolve(sftp);
          });
        }),
      'SFTP 通道建立'
    ).catch((err) => {
      active.sftpPromise = undefined;
      throw err;
    });
  }
  return active.sftpPromise;
}

/** 列出远程目录 */
function sftpList(active: ActiveSsh, path: string): Promise<SftpItem[]> {
  return getSftp(active).then((sftp) =>
    withTimeout(
      () =>
        new Promise<SftpItem[]>((resolve, reject) => {
          sftp.readdir(path, (err, entries) => {
            if (err) return reject(err);
            resolve(
              entries.map((e) => ({
                name: e.filename,
                path: joinRemotePath(path, e.filename),
                isDirectory: e.attrs.isDirectory(),
                size: e.attrs.size ?? 0,
                mtime: (e.attrs.mtime ?? 0) * 1000,
                mode: e.longname
              }))
            );
          });
        }),
      '列目录'
    )
  );
}

/**
 * 上传一批本地文件到远程目录（fastPut 逐文件，进度按块上报）。
 * 对话框选择 + 拖拽直传共用此实现。
 */
async function uploadLocalPaths(
  active: ActiveSsh,
  connId: string,
  remoteDir: string,
  localPaths: string[]
): Promise<number> {
  const sftp = await getSftp(active);
  let uploaded = 0;
  for (const localPath of localPaths) {
    const remotePath = joinRemotePath(remoteDir || '/', basename(localPath));
    // 进度事件：fastPut 的 step 回调按传输块上报（transferred/chunk/total）
    const onProgress: SftpProgress = {
      kind: 'upload',
      fileName: basename(localPath),
      transferred: 0,
      total: 0
    };
    // 无活动超时：step 有进度即重置计时（慢速大文件传输不被 30s 固定超时误杀）
    await withTimeout(
      (notifyActivity) =>
        new Promise<void>((resolve, reject) => {
          sftp.fastPut(
            localPath,
            remotePath,
            {
              step: (totalTransferred, _chunk, fsize) => {
                notifyActivity();
                onProgress.transferred = totalTransferred;
                onProgress.total = fsize;
                reportProgress(active.target, connId, onProgress);
              }
            },
            (err) => {
              if (err) return reject(err);
              // 收尾帧：完成后强制补发（100% 必达，节流窗口内也不会丢，UI 进度条走完）
              if (onProgress.total > 0) onProgress.transferred = onProgress.total;
              reportProgress(active.target, connId, onProgress, true);
              resolve();
            }
          );
        }),
      `上传 ${basename(localPath)}`
    );
    uploaded += 1;
  }
  return uploaded;
}

/**
 * SSH 远程终端 + SFTP handler。
 * 连接常驻主进程（Map<connId, ActiveSsh>），shell 输出通过 ssh:event 推送；
 * 上传/下载走主进程原生对话框选择本地路径（sandbox 渲染层无文件系统访问）。
 */
export function registerSshHandlers(): void {
  // 渲染上下文失效（关窗 / 整页刷新 / 渲染进程崩溃）时回收该上下文发起的 SSH 连接：
  // client/shell/sftp/keepalive 常驻主进程，反复刷新窗口不回收会线性累积
  // 向隧道注册表暴露「在指定连接上打开隧道流」的能力（依赖倒置）：
  // 数据库模块据此复用用户已建立的 SSH 连接做隧道，而无需 import 本模块的连接表，
  // 双方都只依赖 net/forwardRegistry 这层抽象，避免 ssh 内部重构连带打挂数据库模块
  registerSshTunnelProvider({
    isConnected: (connId) => connections.has(connId),
    openStream: (connId, host, port) => {
      const active = connections.get(connId);
      if (!active) throw new Error('所选 SSH 连接未建立，请先在终端模块连接该主机');
      return openJumpTunnel(active.client, host, port);
    }
  });

  onRendererContextLost((contents) => {
    for (const [id, active] of connections) {
      if (active.target === contents) destroyConnection(id);
    }
    // 等待重连的连接不在 connections 里，必须单独回收（见 reconnectTargets 的注释）；
    // 先快照再遍历：cancelAutoReconnect 会在遍历过程中删除条目
    for (const [id, target] of [...reconnectTargets]) {
      if (target === contents) cancelAutoReconnect(id);
    }
  });

  // ── 连接生命周期 ──
  ipcMain.handle(
    IpcChannels.SSH_TEST,
    async (event, config: SshConnectionConfig): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      if (!isValidSshConfig(config)) return { ok: false, error: '无效的连接配置' };
      try {
        const { client, jumpClient } = await connectClient(config);
        // 测试连接不常驻：目标与跳板机连接都立即释放（否则堡垒机上会留下孤儿会话）
        client.end();
        jumpClient?.end();
        hostKeyMismatches.delete(config.id);
        return { ok: true };
      } catch (error) {
        return connectFailure(config.id, error);
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_CONNECT,
    async (event, config: SshConnectionConfig): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      if (!isValidSshConfig(config)) return { ok: false, error: '无效的连接配置' };
      // 代际计数：并发同 id 连接请求时后发者覆盖先发者，先发者建立完成后显式关闭（防孤儿连接 + keepalive 泄漏）
      const generation = (connectGenerations.get(config.id) ?? 0) + 1;
      connectGenerations.set(config.id, generation);
      destroyConnection(config.id);
      try {
        const { client, jumpClient } = await connectClient(config);
        // 建立期间已有更新的同 id 请求：本连接作废，显式 end() 释放（含跳板机连接）
        if (connectGenerations.get(config.id) !== generation) {
          client.end();
          jumpClient?.end();
          return { ok: false, error: '连接请求已被更新的请求取代' };
        }
        // 生命周期监听与登记统一走 attachConnection：与自动重连成功后的收尾逻辑共用一份实现
        attachConnection(config.id, client, jumpClient, config, event.sender);
        hostKeyMismatches.delete(config.id);
        broadcastConnectedIds();
        return { ok: true };
      } catch (error) {
        return connectFailure(config.id, error);
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_IS_CONNECTED,
    (_event, connId: unknown): boolean => isValidConnId(connId) && connections.has(connId)
  );

  ipcMain.handle(IpcChannels.SSH_LIST_CONNECTED, (): string[] => [...connections.keys()]);

  // ── 主机公钥指纹（known_hosts） ──
  /** 信任某连接上一次被拒绝的指纹：仅接受主进程自己记录的那一次（不让渲染层指定要信任什么） */
  ipcMain.handle(
    IpcChannels.SSH_TRUST_HOST_KEY,
    async (event, connId: unknown): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      const mismatch = hostKeyMismatches.get(connId);
      if (!mismatch) return { ok: false, error: '没有待确认的主机指纹，请重新连接以触发校验' };
      try {
        await rememberHostKey(mismatch.host, mismatch.port, mismatch.actual);
        hostKeyMismatches.delete(connId);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: `记录主机指纹失败：${messageOf(error)}` };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_FORGET_HOST_KEY,
    async (event, host: unknown, port: unknown): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      if (typeof host !== 'string' || !host.trim() || host.length > MAX_FIELD_LEN) {
        return { ok: false, error: '无效的主机' };
      }
      if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
        return { ok: false, error: '无效的端口' };
      }
      try {
        await forgetHostKey(host, port as number);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: `清除主机指纹失败：${messageOf(error)}` };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_LIST_KNOWN_HOSTS,
    (): Promise<Array<{ id: string; fingerprint: string }>> => listKnownHosts()
  );

  ipcMain.handle(IpcChannels.SSH_DISCONNECT, (_event, connId: unknown): void => {
    if (!isValidConnId(connId)) return;
    // 手动断开：先取目标窗口，销毁后显式推送 exit——
    // 否则 close 监听因 connections 条目已删（entry?.client === client 不成立）不会触发，会话视图卡「已连接」
    const active = connections.get(connId);
    const target = active?.target;
    destroyConnection(connId);
    broadcastConnectedIds();
    if (target) emit(target, connId, 'exit', '连接已断开');
  });

  // ── 交互 shell 会话（同一连接同时只开一个） ──
  ipcMain.handle(
    IpcChannels.SSH_SHELL_START,
    async (event, connId: unknown): Promise<SshConnectResult> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      const target = event.sender;
      try {
        // 关闭旧会话：先摘除引用并移除监听再销毁，静默关闭——
        // 否则旧 shell 的 close 回调会误推 exit（UI 误判断线）或让新 shell 建立失败时残留已销毁引用
        const previous = active.shell;
        if (previous) {
          active.shell = undefined;
          previous.removeAllListeners();
          try {
            previous.destroy();
          } catch {
            /* 忽略关闭异常 */
          }
        }
        const shell = await withTimeout(
          () =>
            new Promise<ClientChannel>((resolve, reject) => {
              active.client.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (err, stream) => {
                if (err) return reject(err);
                resolve(stream);
              });
            }),
          'shell 会话启动'
        );
        active.shell = shell;
        // 流式解码：UTF-8 多字节字符跨 chunk 保持解码状态，分块边界不乱码（渲染层拿到的是已解码字符串）
        const decoder = new StringDecoder('utf8');
        shell.on('data', (d: Buffer) => emit(target, connId, 'data', decoder.write(d)));
        shell.on('close', () => {
          // 冲刷解码器残留的半个多字节字符（如有），避免流关闭时尾部字节丢失
          const rest = decoder.end();
          if (rest) emit(target, connId, 'data', rest);
          if (active.shell === shell) active.shell = undefined;
          emit(target, connId, 'exit', '会话已关闭');
        });
        shell.on('error', (e: Error) => emit(target, connId, 'error', friendlySshError(e)));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
      }
    }
  );

  ipcMain.handle(IpcChannels.SSH_SHELL_INPUT, (_event, connId: unknown, data: string): void => {
    // 参数校验：connId 合法 + 输入字符串且长度受限（rAF 聚合后单帧可能含多次按键/一次粘贴；上限防被攻陷的渲染层灌入无界数据）
    if (
      !isValidConnId(connId) ||
      typeof data !== 'string' ||
      data.length === 0 ||
      data.length > MAX_SHELL_INPUT_LEN
    ) {
      return;
    }
    connections.get(connId)?.shell?.write(data);
  });

  ipcMain.handle(
    IpcChannels.SSH_SHELL_RESIZE,
    (_event, connId: unknown, rows: number, cols: number): void => {
      if (!isValidConnId(connId)) return;
      // 参数校验：先确认有限数值再 clamp（防 NaN/Infinity 传染到 ssh2 setWindow 分配超大缓冲区）
      const safeRows = Number.isFinite(rows) ? Math.min(1000, Math.max(1, Math.round(rows))) : 24;
      const safeCols = Number.isFinite(cols) ? Math.min(1000, Math.max(1, Math.round(cols))) : 80;
      // setWindow(rows, cols, heightPx, widthPx)：像素按常用字符尺寸估算
      connections.get(connId)?.shell?.setWindow(safeRows, safeCols, safeRows * 16, safeCols * 8);
    }
  );

  // ── 单条命令执行（监控面板 / 高频小命令复用，不走交互 shell） ──
  ipcMain.handle(
    IpcChannels.SSH_EXEC,
    async (_event, connId: unknown, command: string): Promise<SftpResult<string>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 参数校验：命令必须是非空字符串且长度受限（防恶意参数；用户的自有服务器上执行任意命令与 shell 权限一致）
      if (typeof command !== 'string' || !command.trim() || command.length > MAX_CMD_LEN) {
        return { ok: false, error: '无效的命令' };
      }
      try {
        // 无活动超时：命令持续输出即重置计时；挂起（如网络中断）时销毁流并报错，UI 不被无限 busy
        let stream: ClientChannel | undefined;
        const stdout = await withTimeout(
          (notifyActivity) =>
            new Promise<string>((resolve, reject) => {
              active.client.exec(command, (err, execStream) => {
                if (err) return reject(err);
                stream = execStream;
                // 流式解码（多字节字符跨 chunk 不乱码）+ 1MB 输出截断（防失控命令灌爆内存）
                const decoder = new StringDecoder('utf8');
                let out = '';
                let truncated = false;
                execStream.on('data', (d: Buffer) => {
                  notifyActivity();
                  if (truncated) return;
                  out += decoder.write(d);
                  if (out.length > MAX_EXEC_OUTPUT_LEN) {
                    truncated = true;
                    out = out.slice(0, MAX_EXEC_OUTPUT_LEN);
                    execStream.destroy();
                  }
                });
                execStream.on('close', () => {
                  if (!truncated) out += decoder.end();
                  resolve(out);
                });
                execStream.on('error', reject);
              });
            }),
          '命令执行',
          () => stream?.destroy()
        );
        return { ok: true, data: stdout };
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
      }
    }
  );

  // ── SFTP 文件操作 ──
  ipcMain.handle(
    IpcChannels.SFTP_LIST,
    async (_event, connId: unknown, path: unknown): Promise<SftpResult<SftpItem[]>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const items = await sftpList(active, path || '/');
        return { ok: true, data: items };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_UPLOAD,
    async (
      _event,
      connId: unknown,
      remoteDir: unknown
    ): Promise<SftpResult<{ uploaded: number }>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(remoteDir)) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const { canceled, filePaths } = await dialog.showOpenDialog({
          title: '选择要上传的文件',
          properties: ['openFile', 'multiSelections']
        });
        if (canceled || filePaths.length === 0) return { ok: true, data: { uploaded: 0 } };
        const uploaded = await uploadLocalPaths(active, connId, remoteDir, filePaths);
        return { ok: true, data: { uploaded } };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_UPLOAD_PATHS,
    async (
      _event,
      connId: unknown,
      remoteDir: unknown,
      localPaths: string[]
    ): Promise<SftpResult<{ uploaded: number }>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(remoteDir)) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 安全校验：仅接受非空字符串数组，且长度上限（防被攻陷的渲染层滥用）
      if (!Array.isArray(localPaths) || localPaths.length === 0 || localPaths.length > 100) {
        return { ok: false, error: '无效的上传文件列表' };
      }
      if (localPaths.some((p) => typeof p !== 'string' || !p.trim())) {
        return { ok: false, error: '上传路径含空值' };
      }
      try {
        const uploaded = await uploadLocalPaths(active, connId, remoteDir, localPaths);
        return { ok: true, data: { uploaded } };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_DOWNLOAD,
    async (
      _event,
      connId: unknown,
      remotePath: unknown
    ): Promise<SftpResult<{ savedTo: string } | null>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(remotePath)) return { ok: false, error: '无效的路径' };
      if (!remotePath.trim()) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const { canceled, filePath } = await dialog.showSaveDialog({
          title: '保存远程文件',
          defaultPath: basename(remotePath)
        });
        if (canceled || !filePath) return { ok: true, data: null };
        const sftp = await getSftp(active);
        const fileName = basename(remotePath);
        // 下载进度事件（复用 sftp-progress，kind=download）
        const onProgress: SftpProgress = {
          kind: 'download',
          fileName,
          transferred: 0,
          total: 0
        };
        // 无活动超时：step 有进度即重置计时（慢速大文件传输不被 30s 固定超时误杀）
        await withTimeout(
          (notifyActivity) =>
            new Promise<void>((resolve, reject) => {
              sftp.fastGet(
                remotePath,
                filePath,
                {
                  step: (totalTransferred, _chunk, fsize) => {
                    notifyActivity();
                    onProgress.transferred = totalTransferred;
                    onProgress.total = fsize;
                    reportProgress(active.target, connId, onProgress);
                  }
                },
                (err) => {
                  if (err) return reject(err);
                  // 收尾帧：完成后强制补发（100% 必达，节流窗口内也不会丢，UI 进度条走完）
                  if (onProgress.total > 0) onProgress.transferred = onProgress.total;
                  reportProgress(active.target, connId, onProgress, true);
                  resolve();
                }
              );
            }),
          `下载 ${fileName}`
        );
        return { ok: true, data: { savedTo: filePath } };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_DELETE,
    async (_event, connId: unknown, item: SftpItem): Promise<SftpResult<null>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 参数校验：拒绝根目录、超长与非法路径（纵深防御，防被攻陷的渲染层误删）
      if (!item || !isValidRemotePath(item.path) || !item.path.trim() || item.path === '/') {
        return { ok: false, error: '禁止删除根目录' };
      }
      try {
        const sftp = await getSftp(active);
        if (item.isDirectory) {
          // 仅允许删除空目录（非空目录需在终端中清理，避免误删）
          const entries = await sftpList(active, item.path);
          if (entries.length > 0) {
            return { ok: false, error: `目录非空（${entries.length} 项），请在终端中清理后再删除` };
          }
          await withTimeout(
            () =>
              new Promise<void>((resolve, reject) =>
                sftp.rmdir(item.path, (err) => (err ? reject(err) : resolve()))
              ),
            '删除目录'
          );
        } else {
          await withTimeout(
            () =>
              new Promise<void>((resolve, reject) =>
                sftp.unlink(item.path, (err) => (err ? reject(err) : resolve()))
              ),
            '删除文件'
          );
        }
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_MKDIR,
    async (_event, connId: unknown, path: unknown): Promise<SftpResult<null>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      if (!path.trim()) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const sftp = await getSftp(active);
        await withTimeout(
          () =>
            new Promise<void>((resolve, reject) =>
              sftp.mkdir(path, (err) => (err ? reject(err) : resolve()))
            ),
          '新建目录'
        );
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_RENAME,
    async (
      _event,
      connId: unknown,
      oldPath: unknown,
      newPath: unknown
    ): Promise<SftpResult<null>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (
        !isValidRemotePath(oldPath) ||
        !isValidRemotePath(newPath) ||
        !oldPath.trim() ||
        !newPath.trim() ||
        oldPath === '/' ||
        newPath === '/'
      ) {
        return { ok: false, error: '无效的路径' };
      }
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const sftp = await getSftp(active);
        await withTimeout(
          () =>
            new Promise<void>((resolve, reject) =>
              sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()))
            ),
          '重命名'
        );
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_READ_TEXT,
    async (_event, connId: unknown, path: unknown): Promise<SftpResult<string>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      if (!path.trim()) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const sftp = await getSftp(active);
        // 无活动超时：读流有数据即重置计时；挂起（如网络中断）时销毁流并报错，UI 不被无限 busy
        let stream: ReturnType<SFTPWrapper['createReadStream']> | undefined;
        const content = await withTimeout(
          (notifyActivity) =>
            new Promise<string>((resolve, reject) => {
              let data = '';
              stream = sftp.createReadStream(path, { encoding: 'utf8' });
              stream.on('data', (chunk: string) => {
                notifyActivity();
                data += chunk;
                // 限制读取大小（最大 2MB），防止内存溢出
                if (data.length > MAX_TEXT_FILE_LEN) {
                  stream?.destroy();
                  reject(new Error('文件过大（>2MB），请使用下载功能'));
                }
              });
              stream.on('end', () => resolve(data));
              stream.on('error', reject);
            }),
          '读取文件',
          () => stream?.destroy()
        );
        return { ok: true, data: content };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_WRITE_TEXT,
    async (_event, connId: unknown, path: unknown, content: string): Promise<SftpResult<null>> => {
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      if (!path.trim()) return { ok: false, error: '无效的路径' };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 与 READ_TEXT 的 2MB 截断对称：拒绝超大内容（防内存/磁盘滥用）
      if (typeof content !== 'string' || content.length > MAX_TEXT_FILE_LEN) {
        return { ok: false, error: '内容过大（>2MB），请使用上传功能' };
      }
      try {
        const sftp = await getSftp(active);
        // 无活动超时：写流有数据写出（drain）即重置计时；挂起时销毁流并报错，UI 不被无限 busy
        let stream: ReturnType<SFTPWrapper['createWriteStream']> | undefined;
        await withTimeout(
          (notifyActivity) =>
            new Promise<void>((resolve, reject) => {
              stream = sftp.createWriteStream(path, { encoding: 'utf8' });
              stream.on('drain', notifyActivity);
              stream.on('close', resolve);
              stream.on('error', reject);
              stream.end(content);
            }),
          '写入文件',
          () => stream?.destroy()
        );
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  // ── 端口转发（-L / -R / -D） ──
  ipcMain.handle(
    IpcChannels.SSH_FORWARD_START,
    async (event, connId: string, rule: SshForwardRule): Promise<SshForwardResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: 'IPC 调用来源不可信' };
      if (!isValidConnId(connId)) return { ok: false, error: '连接 id 不合法' };
      const invalid = validateForwardRule(rule);
      if (invalid) return { ok: false, error: invalid };
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立，请先连接该主机' };
      try {
        const status = await startForward(connId, active.client, rule);
        return { ok: true, status };
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_FORWARD_STOP,
    async (event, connId: string, ruleId: string): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedSender(event)) return { ok: false, error: 'IPC 调用来源不可信' };
      if (!isValidConnId(connId)) return { ok: false, error: '连接 id 不合法' };
      if (typeof ruleId !== 'string' || !ruleId.trim() || ruleId.length > 128) {
        return { ok: false, error: '规则 id 不合法' };
      }
      // 幂等：规则不存在时也返回成功（用户重复点击停止不应报错）
      await stopForward(connId, ruleId);
      return { ok: true };
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_FORWARD_LIST,
    (event, connId?: string): SshForwardStatus[] => {
      if (!isTrustedSender(event)) return [];
      if (connId !== undefined && !isValidConnId(connId)) return [];
      return listForwards(connId);
    }
  );

  // 应用退出时统一关闭全部 SSH 连接（client/shell/sftp 常驻主进程）
  registerQuitCleanup(() => {
    // 重连中的条目不在 connections 里：退出时若不清掉定时器，退出流程会在
    // 「等待重连」上白等一个退避周期，甚至在下一次重试里拉起一条没人会关的连接
    for (const id of [...reconnectors.keys()]) cancelAutoReconnect(id);
    for (const id of [...connections.keys()]) {
      destroyConnection(id);
    }
  });
}
