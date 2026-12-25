import { dialog, ipcMain } from 'electron';
import { basename, isAbsolute } from 'path';
import { StringDecoder } from 'string_decoder';
import type { ClientChannel, SFTPWrapper } from 'ssh2';
import { registerSshTunnelProvider } from '../../../net/forwardRegistry';
import { messageOf } from '@shared/utils';
import { isTrustedSender } from '../../security/trust';
import { onRendererContextLost, registerQuitCleanup } from '../../lifecycle';
import {
  IpcChannels,
  type SftpItem,
  type SftpResult,
  type SshConnectResult,
  type SshConnectionConfig,
  type SshForwardResult,
  type SshForwardRule,
  type SshForwardStatus
} from '@shared/types';
import {
  MAX_FIELD_LEN,
  isValidConnId,
  isValidRemoteName,
  isValidRemotePath,
  isValidSshConfig,
  remoteNameOf
} from './validate';
import { friendlySftpError, friendlySshError } from './errors';
import { listForwards, startForward, stopForward, validateForwardRule } from './forward';
import { forgetHostKey, listKnownHosts, rememberHostKey } from './knownHosts';
import {
  clearHostKeyMismatch,
  connectClient,
  connectFailure,
  hostKeyMismatchOf,
  isLatestConnectGeneration,
  nextConnectGeneration,
  openJumpTunnel
} from './connection';
import {
  attachConnection,
  cancelAutoReconnectsOf,
  destroyConnection,
  handleRendererContextLost,
  rendererContextGeneration
} from './lifecycle';
import {
  confirmOverwrite,
  downloadToLocal,
  findUploadConflicts,
  getSftp,
  sftpList,
  uploadLocalPaths,
  writeRemoteFile,
  type SftpUploadResult
} from './sftp';
import {
  broadcastConnectedIds,
  connectionIds,
  emit,
  emitShellData,
  flushShellOutput,
  getActive,
  hasConnection,
  isTransferCancelled,
  requestTransferCancel,
  withTimeout
} from './runtime';

/**
 * SSH 远程终端 + SFTP 的 IPC 入口。
 *
 * 本文件只做「参数校验 → 调实现 → 收结果」，实现按归属分在四个子模块：
 * - connection.ts：拨号、主机公钥校验、跳板机中转、并发连接代际
 * - lifecycle.ts：连接登记、意外断线自动重连、断开/窗口销毁/退出回收
 * - sftp.ts：SFTP 通道、目录列举、上传下载（含同名覆盖确认）
 * - runtime.ts：活动连接表、事件推送、无活动超时、进度节流
 *
 * 连接常驻主进程（connId → ActiveSsh），shell 输出通过 ssh:event 推送；
 * 上传/下载走主进程原生对话框选择本地路径（sandbox 渲染层无文件系统访问）。
 */

/** SSH 命令长度上限（命令 4KB） */
const MAX_CMD_LEN = 4096;
/** SSH_EXEC 单次输出累计上限（超出即截断并销毁流） */
const MAX_EXEC_OUTPUT_LEN = 1024 * 1024;
/** 文本文件读写大小上限（与 READ_TEXT 截断阈值一致） */
const MAX_TEXT_FILE_LEN = 2 * 1024 * 1024;
/** 单次 shell 输入长度上限（普通 1MB，容纳超大粘贴，防无界数据灌入） */
const MAX_SHELL_INPUT_LEN = 1024 * 1024;

/**
 * SHELL_START 的按连接串行锁：同一连接同时只应存在一个 shell。
 *
 * 此前无互斥：两次并发 invoke（StrictMode 重挂 / 自动重连叠加手动重连）各自读到同一个
 * 空的 `active.shell`，同时 `client.shell()` 建出两条；后写者覆盖引用，前者成孤儿——
 * 它的 close 因 `active.shell === shell` 不成立而不摘除，data 仍往同一 connId 推，
 * 结果就是远端 PTY 泄漏 + 终端双路混流。串行化后，后到者读到的 previous 已是真实旧会话。
 */
const shellStartQueue = new Map<string, Promise<unknown>>();

function serialShellStart<T>(connId: string, task: () => Promise<T>): Promise<T> {
  const prev = shellStartQueue.get(connId) ?? Promise.resolve();
  // 前一个失败不应阻断后一个：onRejected 同样进入 task
  const next = prev.then(task, task);
  shellStartQueue.set(connId, next);
  const release = (): void => {
    if (shellStartQueue.get(connId) === next) shellStartQueue.delete(connId);
  };
  next.then(release, release);
  return next;
}

export function registerSshHandlers(): void {
  // 向隧道注册表暴露「在指定连接上打开隧道流」的能力（依赖倒置）：
  // 数据库模块据此复用用户已建立的 SSH 连接做隧道，而无需 import 本模块的连接表，
  // 双方都只依赖 net/forwardRegistry 这层抽象，避免 ssh 内部重构连带打挂数据库模块
  registerSshTunnelProvider({
    isConnected: (connId) => hasConnection(connId),
    openStream: (connId, host, port) => {
      const active = getActive(connId);
      if (!active) throw new Error('所选 SSH 连接未建立，请先在终端模块连接该主机');
      return openJumpTunnel(active.client, host, port);
    }
  });

  // 渲染上下文失效（关窗 / 整页刷新 / 渲染进程崩溃）时回收该上下文发起的 SSH 连接：
  // client/shell/sftp/keepalive 常驻主进程，反复刷新窗口不回收会线性累积。
  // 等待重连的连接不在连接表里（见 lifecycle 的 reconnectTargets 注释），必须单独回收
  onRendererContextLost(handleRendererContextLost);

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
        clearHostKeyMismatch(config.id);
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
      const generation = nextConnectGeneration(config.id);
      const contextGen = rendererContextGeneration(event.sender);
      destroyConnection(config.id);
      try {
        const { client, jumpClient } = await connectClient(config);
        // 建立期间已有更新的同 id 请求：本连接作废，显式 end() 释放（含跳板机连接）
        if (!isLatestConnectGeneration(config.id, generation)) {
          client.end();
          jumpClient?.end();
          return { ok: false, error: '连接请求已被更新的请求取代' };
        }
        // 建立期间窗口已刷新/关闭/崩溃：整页刷新复用同一 WebContents，isDestroyed() 不足以识别，
        // 必须用上下文代际判定。握手成功也没人认领，keepalive 常驻连接会成孤儿——直接丢弃
        if (event.sender.isDestroyed() || rendererContextGeneration(event.sender) !== contextGen) {
          client.end();
          jumpClient?.end();
          return { ok: false, error: '窗口已关闭或页面已刷新，连接已取消' };
        }
        // 生命周期监听与登记统一走 attachConnection：与自动重连成功后的收尾逻辑共用一份实现
        attachConnection(config.id, client, jumpClient, config, event.sender);
        clearHostKeyMismatch(config.id);
        broadcastConnectedIds();
        return { ok: true };
      } catch (error) {
        return connectFailure(config.id, error);
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_IS_CONNECTED,
    (_event, connId: unknown): boolean => isValidConnId(connId) && hasConnection(connId)
  );

  ipcMain.handle(IpcChannels.SSH_LIST_CONNECTED, (): string[] => connectionIds());

  // ── 主机公钥指纹（known_hosts） ──
  /** 信任某连接上一次被拒绝的指纹：仅接受主进程自己记录的那一次（不让渲染层指定要信任什么） */
  ipcMain.handle(
    IpcChannels.SSH_TRUST_HOST_KEY,
    async (event, connId: unknown): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      if (!isValidConnId(connId)) return { ok: false, error: '无效的连接 id' };
      const mismatch = hostKeyMismatchOf(connId);
      if (!mismatch) return { ok: false, error: '没有待确认的主机指纹，请重新连接以触发校验' };
      try {
        await rememberHostKey(mismatch.host, mismatch.port, mismatch.actual);
        clearHostKeyMismatch(connId);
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
    (event): Promise<Array<{ id: string; fingerprint: string }>> =>
      isTrustedSender(event) ? listKnownHosts() : Promise.resolve([])
  );

  ipcMain.handle(IpcChannels.SSH_DISCONNECT, (event, connId: unknown): void => {
    if (!isTrustedSender(event) || !isValidConnId(connId)) return;
    // 手动断开：先取活动连接的目标窗口，销毁后显式推送 exit——
    // 否则 close 监听因连接表条目已删（entry?.client === client 不成立）不会触发，会话视图卡「已连接」。
    // 若连接正处于自动重连等待期（不在连接表），destroyConnection 会返回被取消条目的归属窗口，
    // 同样补发 exit，避免 UI 停在「重连中…」
    const activeTarget = getActive(connId)?.target;
    const pendingTarget = destroyConnection(connId);
    broadcastConnectedIds();
    emit(activeTarget ?? pendingTarget, connId, 'exit', '连接已断开');
  });

  // ── 交互 shell 会话（同一连接同时只开一个） ──
  ipcMain.handle(
    IpcChannels.SSH_SHELL_START,
    async (event, connId: unknown): Promise<SshConnectResult> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      const active = getActive(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      const target = event.sender;
      try {
        return await serialShellStart(connId, async () => {
          // 排队期间连接可能已被销毁：进入临界区后重新取一次，避免在死 client 上建 shell
          const session = getActive(connId);
          if (!session) return { ok: false, error: 'SSH 连接未建立' };
          // 关闭旧会话：先摘除引用并移除监听再销毁，静默关闭——
          // 否则旧 shell 的 close 回调会误推 exit（UI 误判断线）或让新 shell 建立失败时残留已销毁引用
          const previous = session.shell;
          if (previous) {
            session.shell = undefined;
            previous.removeAllListeners();
            try {
              previous.destroy();
            } catch {
              /* 忽略关闭异常 */
            }
          }
          // 套用最近一次缓存的终端尺寸：初始 resize 与 shell 建立存在时序竞态
          // （渲染层挂载即发 resize，此刻 shell 可能尚未创建），且自动重连重建 shell 时
          // ResizeObserver 不会触发——不缓存则重连后远端 pty 恒为 80×24
          const size = session.shellSize ?? { rows: 24, cols: 80 };
          const shell = await withTimeout(
            () =>
              new Promise<ClientChannel>((resolve, reject) => {
                session.client.shell(
                  { term: 'xterm-256color', cols: size.cols, rows: size.rows },
                  (err, stream) => {
                    if (err) return reject(err);
                    resolve(stream);
                  }
                );
              }),
            'shell 会话启动'
          );
          session.shell = shell;
          // 流式解码：UTF-8 多字节字符跨 chunk 保持解码状态，分块边界不乱码（渲染层拿到的是已解码字符串）。
          // 输出经 emitShellData 合并（16ms 一帧一次 IPC）：逐块直发在高频输出时会洪泛 IPC
          const decoder = new StringDecoder('utf8');
          shell.on('data', (d: Buffer) => emitShellData(target, connId, decoder.write(d)));
          shell.on('close', () => {
            // 冲刷解码器残留的半个多字节字符（如有），避免流关闭时尾部字节丢失
            const rest = decoder.end();
            if (rest) emitShellData(target, connId, rest);
            // 先冲刷合并缓冲再通报退出：否则「exit」抢在最后一段输出前面到达，终端尾部错位
            flushShellOutput(connId);
            if (session.shell === shell) session.shell = undefined;
            emit(target, connId, 'exit', '会话已关闭');
          });
          shell.on('error', (e: Error) => {
            // 与 close 同理：错误提示必须排在已有输出之后
            flushShellOutput(connId);
            emit(target, connId, 'error', friendlySshError(e));
          });
          return { ok: true };
        });
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
      }
    }
  );

  ipcMain.handle(IpcChannels.SSH_SHELL_INPUT, (event, connId: unknown, data: string): void => {
    // 参数校验：来源可信 + connId 合法 + 输入字符串且长度受限（rAF 聚合后单帧可能含多次按键/一次粘贴；上限防被攻陷的渲染层灌入无界数据）
    if (
      !isTrustedSender(event) ||
      !isValidConnId(connId) ||
      typeof data !== 'string' ||
      data.length === 0 ||
      data.length > MAX_SHELL_INPUT_LEN
    ) {
      return;
    }
    getActive(connId)?.shell?.write(data);
  });

  ipcMain.handle(
    IpcChannels.SSH_SHELL_RESIZE,
    (event, connId: unknown, rows: number, cols: number): void => {
      if (!isTrustedSender(event) || !isValidConnId(connId)) return;
      // 参数校验：先确认有限数值再 clamp（防 NaN/Infinity 传染到 ssh2 setWindow 分配超大缓冲区）
      const safeRows = Number.isFinite(rows) ? Math.min(1000, Math.max(1, Math.round(rows))) : 24;
      const safeCols = Number.isFinite(cols) ? Math.min(1000, Math.max(1, Math.round(cols))) : 80;
      // 缓存尺寸：shell 尚未建立（或重连重建）时，建 shell 要套用最近一次值
      const active = getActive(connId);
      if (active) active.shellSize = { rows: safeRows, cols: safeCols };
      // setWindow(rows, cols, heightPx, widthPx)：像素按常用字符尺寸估算
      active?.shell?.setWindow(safeRows, safeCols, safeRows * 16, safeCols * 8);
    }
  );

  // ── 单条命令执行（监控面板 / 高频小命令复用，不走交互 shell） ──
  ipcMain.handle(
    IpcChannels.SSH_EXEC,
    async (event, connId: unknown, command: string): Promise<SftpResult<string>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      const active = getActive(connId);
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
    async (event, connId: unknown, path: unknown): Promise<SftpResult<SftpItem[]>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      const active = getActive(connId);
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
    async (event, connId: unknown, remoteDir: unknown): Promise<SftpResult<SftpUploadResult>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(remoteDir)) return { ok: false, error: '无效的路径' };
      const active = getActive(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const { canceled, filePaths } = await dialog.showOpenDialog({
          title: '选择要上传的文件',
          properties: ['openFile', 'multiSelections']
        });
        if (canceled || filePaths.length === 0) {
          return { ok: true, data: { uploaded: 0, failed: [] } };
        }
        // 同名覆盖二次确认：用户取消则一个文件都不写（uploaded=0 让渲染层不提示「上传完成」）
        if (!(await confirmOverwrite(await findUploadConflicts(active, remoteDir, filePaths)))) {
          return { ok: true, data: { uploaded: 0, failed: [] } };
        }
        return { ok: true, data: await uploadLocalPaths(active, connId, remoteDir, filePaths) };
      } catch (error) {
        // 取消不是错误：返回「已取消」语义，让渲染层给中性提示而不是红色报错
        if (isTransferCancelled(error)) {
          return { ok: true, data: { uploaded: 0, failed: [], cancelled: true } };
        }
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_UPLOAD_PATHS,
    async (
      event,
      connId: unknown,
      remoteDir: unknown,
      localPaths: string[]
    ): Promise<SftpResult<SftpUploadResult>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(remoteDir)) return { ok: false, error: '无效的路径' };
      const active = getActive(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 安全校验：仅接受非空字符串数组，且长度上限（防被攻陷的渲染层滥用）
      if (!Array.isArray(localPaths) || localPaths.length === 0 || localPaths.length > 100) {
        return { ok: false, error: '无效的上传文件列表' };
      }
      if (localPaths.some((p) => typeof p !== 'string' || !p.trim())) {
        return { ok: false, error: '上传路径含空值' };
      }
      // 路径卫生：必须是本机绝对路径。localPaths 完全由渲染层提供，渲染层被攻陷时
      // 可把任意本地文件传到它控制的 SSH 服务器（凭据外传通道）；绝对路径校验 + 长度上限
      // 无法根治该面（真根治需要 preload 侧拖拽来源白名单），但挡住相对路径与超长注入
      if (localPaths.some((p) => !isAbsolute(p) || p.length > 1024)) {
        return { ok: false, error: '上传路径必须为本机绝对路径' };
      }
      try {
        // 拖拽直传同样做同名预检（与对话框路径共用同一套确认逻辑）
        if (!(await confirmOverwrite(await findUploadConflicts(active, remoteDir, localPaths)))) {
          return { ok: true, data: { uploaded: 0, failed: [] } };
        }
        return { ok: true, data: await uploadLocalPaths(active, connId, remoteDir, localPaths) };
      } catch (error) {
        // 取消不是错误：返回「已取消」语义，让渲染层给中性提示而不是红色报错
        if (isTransferCancelled(error)) {
          return { ok: true, data: { uploaded: 0, failed: [], cancelled: true } };
        }
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_DOWNLOAD,
    async (
      event,
      connId: unknown,
      remotePath: unknown
    ): Promise<SftpResult<{ savedTo: string } | null>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(remotePath)) return { ok: false, error: '无效的路径' };
      if (!remotePath.trim()) return { ok: false, error: '无效的路径' };
      const active = getActive(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const { canceled, filePath } = await dialog.showSaveDialog({
          title: '保存远程文件',
          defaultPath: basename(remotePath)
        });
        if (canceled || !filePath) return { ok: true, data: null };
        await downloadToLocal(active, connId, remotePath, filePath);
        return { ok: true, data: { savedTo: filePath } };
      } catch (error) {
        // 用户取消：与「保存对话框取消」同语义（data=null），渲染层不提示成功；
        // 本地半截文件已由 downloadToLocal 清理
        if (isTransferCancelled(error)) return { ok: true, data: null };
        return { ok: false, error: friendlySftpError(error) };
      }
    }
  );

  // 取消进行中的上传/下载：ssh2 无中止接口，实现方式见 sftp.ts 的 withTransferCancel
  ipcMain.handle(IpcChannels.SFTP_CANCEL, (event, connId: unknown): boolean => {
    if (!isTrustedSender(event) || !isValidConnId(connId)) return false;
    return requestTransferCancel(connId);
  });

  ipcMain.handle(
    IpcChannels.SFTP_DELETE,
    async (event, connId: unknown, item: SftpItem): Promise<SftpResult<null>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      const active = getActive(connId);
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
    async (event, connId: unknown, path: unknown): Promise<SftpResult<null>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path) || !isValidRemoteName(remoteNameOf(path))) {
        return { ok: false, error: '无效的目录名' };
      }
      const active = getActive(connId);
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
      event,
      connId: unknown,
      oldPath: unknown,
      newPath: unknown
    ): Promise<SftpResult<null>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (
        !isValidRemotePath(oldPath) ||
        !isValidRemotePath(newPath) ||
        !isValidRemoteName(remoteNameOf(newPath)) ||
        !oldPath.trim() ||
        !newPath.trim() ||
        oldPath === '/' ||
        newPath === '/'
      ) {
        return { ok: false, error: '无效的路径或新文件名' };
      }
      const active = getActive(connId);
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
    async (event, connId: unknown, path: unknown): Promise<SftpResult<string>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      if (!path.trim()) return { ok: false, error: '无效的路径' };
      const active = getActive(connId);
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
    async (event, connId: unknown, path: unknown, content: string): Promise<SftpResult<null>> => {
      if (!isTrustedSender(event) || !isValidConnId(connId))
        return { ok: false, error: '无效的连接 id' };
      if (!isValidRemotePath(path)) return { ok: false, error: '无效的路径' };
      if (!path.trim()) return { ok: false, error: '无效的路径' };
      const active = getActive(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 与 READ_TEXT 的 2MB 截断对称：拒绝超大内容（防内存/磁盘滥用）
      if (typeof content !== 'string' || content.length > MAX_TEXT_FILE_LEN) {
        return { ok: false, error: '内容过大（>2MB），请使用上传功能' };
      }
      try {
        // 原子写：临时文件 + 备份替换（失败回滚），不再直接截断目标文件
        await writeRemoteFile(active, path.trim(), content);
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
      const active = getActive(connId);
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
      try {
        await stopForward(connId, ruleId);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlySshError(error) };
      }
    }
  );

  ipcMain.handle(IpcChannels.SSH_FORWARD_LIST, (event, connId?: string): SshForwardStatus[] => {
    if (!isTrustedSender(event)) return [];
    if (connId !== undefined && !isValidConnId(connId)) return [];
    return listForwards(connId);
  });

  // 应用退出时统一关闭全部 SSH 连接（client/shell/sftp 常驻主进程）
  registerQuitCleanup(() => {
    // 重连中的条目不在连接表里：退出时若不清掉定时器，退出流程会在
    // 「等待重连」上白等一个退避周期，甚至在下一次重试里拉起一条没人会关的连接
    cancelAutoReconnectsOf();
    for (const id of connectionIds()) destroyConnection(id);
  });
}
