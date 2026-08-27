import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  webContents,
  type WebContents
} from 'electron';
import { basename } from 'path';
import { StringDecoder } from 'string_decoder';
// ssh2 仅在建立连接/测试连接时按需加载（lazyRequire），避免主进程启动时急切 require 重依赖；
// 类型仍静态导入（编译期擦除，无运行时代价）
import type { Client, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import { lazyRequire } from '../../lazyRequire';
import { ENC_PREFIX, joinRemotePath } from '@shared/utils';
import { isTrustedSender } from '../trust';
import { isValidConnId, isValidRemotePath } from './sshValidate';
import { friendlySftpError, friendlySshError } from './sshErrors';
import {
  IpcChannels,
  type SftpProgress,
  type SshConnectResult,
  type SshConnectionConfig,
  type SshEvent,
  type SftpItem,
  type SftpResult
} from '@shared/types';

/** 解析凭据：加密存储的值（enc: 前缀）在主进程内解密，绝不把密文/明文经渲染层流转 */
function resolveSecret(value: string): string {
  if (value.startsWith(ENC_PREFIX)) {
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      throw new Error('凭据解密失败（系统密钥已变更？），请重新保存连接密码');
    }
  }
  return value;
}

/** 活动 SSH 连接（client + 惰性 shell/sftp，按连接 id 管理） */
interface ActiveSsh {
  client: Client;
  shell?: ClientChannel;
  sftp?: SFTPWrapper;
  /** SFTP 通道建立中（并发操作共用同一次建立，避免重复开通道） */
  sftpPromise?: Promise<SFTPWrapper>;
  /** 发起该连接的窗口（窗口销毁时清理连接） */
  target?: WebContents;
}

const connections = new Map<string, ActiveSsh>();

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
/** 连接配置字符串字段长度上限（id/name/host/user） */
const MAX_FIELD_LEN = 512;
/** 密码/私钥口令长度上限（含 enc: 密文形态；AGENTS.md §5.2：凭据密文 1.4MB） */
const MAX_SECRET_LEN = Math.round(1.4 * 1024 * 1024);
/** 私钥内容长度上限（OpenSSH 私钥通常 <8KB，留足多密钥/注释余量） */
const MAX_PRIVATE_KEY_LEN = 64 * 1024;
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
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.SSH_CONNECTED_CHANGED, [...connections.keys()]);
  }
}

/** 校验连接配置形状：端口为 1-65535 整数，字符串字段为有限长度字符串（防 NaN/负端口/超长字段） */
function isValidSshConfig(config: SshConnectionConfig): boolean {
  if (!config || typeof config !== 'object') return false;
  const { id, name, host, user, password, privateKey, port, authType } = config;
  const isStr = (v: unknown, max: number): boolean => typeof v === 'string' && v.length <= max;
  return (
    isStr(id, MAX_FIELD_LEN) &&
    isStr(name, MAX_FIELD_LEN) &&
    isStr(host, MAX_FIELD_LEN) &&
    isStr(user, MAX_FIELD_LEN) &&
    isStr(password, MAX_SECRET_LEN) &&
    isStr(privateKey, MAX_PRIVATE_KEY_LEN) &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    (authType === 'password' || authType === 'privateKey')
  );
}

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

/** 建立 SSH 连接（promise 化：ready 成功 / error|timeout|close 失败） */
function connectClient(config: SshConnectionConfig): Promise<Client> {
  // 延迟加载 ssh2：首次连接/测试时才 require（Node 模块缓存保证只加载一次）
  const { Client } = lazyRequire<typeof import('ssh2')>('ssh2');
  return new Promise((resolve, reject) => {
    const client = new Client();
    const connConfig: ConnectConfig = {
      host: config.host,
      port: config.port,
      username: config.user,
      readyTimeout: 15_000,
      keepaliveInterval: 10_000
    };
    // 凭据在主进程内解密（渲染层仅传 enc: 密文，防 XSS 窃取明文口令/私钥）
    if (config.authType === 'privateKey' && config.privateKey.trim()) {
      connConfig.privateKey = resolveSecret(config.privateKey);
      if (config.password) connConfig.passphrase = resolveSecret(config.password);
    } else {
      connConfig.password = resolveSecret(config.password);
    }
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
    client.connect(connConfig);
  });
}

/** 销毁连接（含 shell / sftp / client） */
function destroyConnection(connId: string): void {
  const active = connections.get(connId);
  if (!active) return;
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
  connections.delete(connId);
  progressLastEmitAt.delete(connId);
  connectGenerations.delete(connId);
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
  // 窗口销毁时清理该窗口发起的 SSH 连接（client/shell/sftp 常驻主进程，防反复开关窗口累积泄漏）
  const hookDestroyed = (contents: WebContents) => {
    contents.once('destroyed', () => {
      for (const [id, active] of connections) {
        if (active.target === contents) {
          destroyConnection(id);
        }
      }
    });
  };
  for (const wc of webContents.getAllWebContents()) hookDestroyed(wc);
  app.on('web-contents-created', (_event, wc) => hookDestroyed(wc));

  // ── 连接生命周期 ──
  ipcMain.handle(
    IpcChannels.SSH_TEST,
    async (event, config: SshConnectionConfig): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      if (!isValidSshConfig(config)) return { ok: false, error: '无效的连接配置' };
      try {
        const client = await connectClient(config);
        client.end();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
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
        const client = await connectClient(config);
        // 建立期间已有更新的同 id 请求：本连接作废，显式 end() 释放（keepalive 定时器随之停止）
        if (connectGenerations.get(config.id) !== generation) {
          client.end();
          return { ok: false, error: '连接请求已被更新的请求取代' };
        }
        client.on('close', () => {
          const entry = connections.get(config.id);
          if (entry?.client === client) {
            connections.delete(config.id);
            progressLastEmitAt.delete(config.id);
            broadcastConnectedIds();
            // 通知渲染层连接已断开（含网络中断等未开 shell 的场景），
            // 让会话视图同步「已断开」并提供手动重连入口
            if (entry.target) emit(entry.target, config.id, 'exit', '连接已断开');
          }
        });
        // ready 之后的运行时错误（如网络断开）由 close 收尾清理
        client.on('error', () => {
          /* 忽略，close 事件负责清理 */
        });
        connections.set(config.id, { client, target: event.sender });
        broadcastConnectedIds();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_IS_CONNECTED,
    (_event, connId: unknown): boolean => isValidConnId(connId) && connections.has(connId)
  );

  ipcMain.handle(IpcChannels.SSH_LIST_CONNECTED, (): string[] => [...connections.keys()]);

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

  // 应用退出时统一关闭全部 SSH 连接（client/shell/sftp 常驻主进程）
  app.on('before-quit', () => {
    for (const id of [...connections.keys()]) {
      destroyConnection(id);
    }
  });
}
