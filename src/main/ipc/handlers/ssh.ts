import { app, dialog, ipcMain, safeStorage, webContents, type WebContents } from 'electron';
import { basename } from 'path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { joinRemotePath, messageOf } from '@shared/utils';
import { isTrustedSender } from '../trust';
import {
  IpcChannels,
  type SftpProgress,
  type SshConnectResult,
  type SshConnectionConfig,
  type SshEvent,
  type SftpItem,
  type SftpResult
} from '@shared/types';

/** 加密后的密码前缀标记 */
const ENC_PREFIX = 'enc:';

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
  /** 发起该连接的窗口（窗口销毁时清理连接） */
  target?: WebContents;
}

const connections = new Map<string, ActiveSsh>();

/** 向发起窗口推送 SSH 会话事件 */
function emit(target: WebContents, connId: string, type: SshEvent['type'], data?: string): void {
  if (target.isDestroyed()) return;
  target.send(IpcChannels.SSH_EVENT, { connId, type, data, time: Date.now() } satisfies SshEvent);
}

/** 建立 SSH 连接（promise 化：ready 成功 / error|timeout|close 失败） */
function connectClient(config: SshConnectionConfig): Promise<Client> {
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
      const message = err instanceof Error ? err.message : String(err);
      // ssh2 握手超时（readyTimeout 到期）的错误消息为英文，翻译为友好中文提示
      if (/timed out while waiting for handshake/i.test(message)) {
        reject(new Error('SSH 握手超时：15 秒内未完成连接握手，请检查主机地址、端口与网络连通性'));
        return;
      }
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
}

/** 获取（惰性建立）SFTP 通道 */
function getSftp(active: ActiveSsh): Promise<SFTPWrapper> {
  if (active.sftp) return Promise.resolve(active.sftp);
  return new Promise((resolve, reject) => {
    active.client.sftp((err, sftp) => {
      if (err) return reject(err);
      active.sftp = sftp;
      resolve(sftp);
    });
  });
}

/** 列出远程目录 */
function sftpList(active: ActiveSsh, path: string): Promise<SftpItem[]> {
  return getSftp(active).then(
    (sftp) =>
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
      })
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
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(
        localPath,
        remotePath,
        {
          step: (totalTransferred, _chunk, fsize) => {
            onProgress.transferred = totalTransferred;
            onProgress.total = fsize;
            if (active.target && !active.target.isDestroyed()) {
              emit(active.target, connId, 'sftp-progress', JSON.stringify(onProgress));
            }
          }
        },
        (err) => (err ? reject(err) : resolve())
      );
    });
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
      try {
        const client = await connectClient(config);
        client.end();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SSH_CONNECT,
    async (event, config: SshConnectionConfig): Promise<SshConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      destroyConnection(config.id);
      try {
        const client = await connectClient(config);
        client.on('close', () => {
          const entry = connections.get(config.id);
          if (entry?.client === client) {
            connections.delete(config.id);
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
        return { ok: true };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(IpcChannels.SSH_IS_CONNECTED, (_event, connId: string): boolean =>
    connections.has(connId)
  );

  ipcMain.handle(IpcChannels.SSH_DISCONNECT, (_event, connId: string): void => {
    destroyConnection(connId);
  });

  // ── 交互 shell 会话（同一连接同时只开一个） ──
  ipcMain.handle(
    IpcChannels.SSH_SHELL_START,
    async (event, connId: string): Promise<SshConnectResult> => {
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
        const shell = await new Promise<ClientChannel>((resolve, reject) => {
          active.client.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (err, stream) => {
            if (err) return reject(err);
            resolve(stream);
          });
        });
        active.shell = shell;
        shell.on('data', (d: Buffer) => emit(target, connId, 'data', d.toString('utf8')));
        shell.on('close', () => {
          if (active.shell === shell) active.shell = undefined;
          emit(target, connId, 'exit', '会话已关闭');
        });
        shell.on('error', (e: Error) => emit(target, connId, 'error', messageOf(e)));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(IpcChannels.SSH_SHELL_INPUT, (_event, connId: string, data: string): void => {
    connections.get(connId)?.shell?.write(data);
  });

  ipcMain.handle(
    IpcChannels.SSH_SHELL_RESIZE,
    (_event, connId: string, rows: number, cols: number): void => {
      // 参数校验：clamp 到合理范围，防恶意/异常值导致 ssh2 分配过大缓冲区
      const safeRows = Math.min(1000, Math.max(1, Math.round(rows)));
      const safeCols = Math.min(1000, Math.max(1, Math.round(cols)));
      // setWindow(rows, cols, heightPx, widthPx)：像素按常用字符尺寸估算
      connections.get(connId)?.shell?.setWindow(safeRows, safeCols, safeRows * 16, safeCols * 8);
    }
  );

  // ── 单条命令执行（监控面板 / 高频小命令复用，不走交互 shell） ──
  ipcMain.handle(
    IpcChannels.SSH_EXEC,
    async (_event, connId: string, command: string): Promise<SftpResult<string>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 参数校验：命令必须是非空字符串且长度受限（防恶意参数；用户的自有服务器上执行任意命令与 shell 权限一致）
      if (typeof command !== 'string' || !command.trim() || command.length > 4096) {
        return { ok: false, error: '无效的命令' };
      }
      try {
        const stdout = await new Promise<string>((resolve, reject) => {
          active.client.exec(command, (err, stream) => {
            if (err) return reject(err);
            let out = '';
            stream.on('data', (d: Buffer) => {
              out += d.toString('utf8');
            });
            stream.on('close', () => resolve(out));
            stream.on('error', reject);
          });
        });
        return { ok: true, data: stdout };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  // ── SFTP 文件操作 ──
  ipcMain.handle(
    IpcChannels.SFTP_LIST,
    async (_event, connId: string, path: string): Promise<SftpResult<SftpItem[]>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const items = await sftpList(active, path || '/');
        return { ok: true, data: items };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_UPLOAD,
    async (
      _event,
      connId: string,
      remoteDir: string
    ): Promise<SftpResult<{ uploaded: number }>> => {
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
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_UPLOAD_PATHS,
    async (
      _event,
      connId: string,
      remoteDir: string,
      localPaths: string[]
    ): Promise<SftpResult<{ uploaded: number }>> => {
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
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_DOWNLOAD,
    async (
      _event,
      connId: string,
      remotePath: string
    ): Promise<SftpResult<{ savedTo: string } | null>> => {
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
        await new Promise<void>((resolve, reject) => {
          sftp.fastGet(
            remotePath,
            filePath,
            {
              step: (totalTransferred, _chunk, fsize) => {
                onProgress.transferred = totalTransferred;
                onProgress.total = fsize;
                if (active.target && !active.target.isDestroyed()) {
                  emit(active.target, connId, 'sftp-progress', JSON.stringify(onProgress));
                }
              }
            },
            (err) => (err ? reject(err) : resolve())
          );
        });
        return { ok: true, data: { savedTo: filePath } };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_DELETE,
    async (_event, connId: string, item: SftpItem): Promise<SftpResult<null>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      // 参数校验：拒绝根目录与非法路径（纵深防御，防被攻陷的渲染层误删）
      if (!item || typeof item.path !== 'string' || !item.path.trim() || item.path === '/') {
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
          await new Promise<void>((resolve, reject) =>
            sftp.rmdir(item.path, (err) => (err ? reject(err) : resolve()))
          );
        } else {
          await new Promise<void>((resolve, reject) =>
            sftp.unlink(item.path, (err) => (err ? reject(err) : resolve()))
          );
        }
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_MKDIR,
    async (_event, connId: string, path: string): Promise<SftpResult<null>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const sftp = await getSftp(active);
        await new Promise<void>((resolve, reject) =>
          sftp.mkdir(path, (err) => (err ? reject(err) : resolve()))
        );
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_RENAME,
    async (_event, connId: string, oldPath: string, newPath: string): Promise<SftpResult<null>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      if (!oldPath || !newPath || oldPath === '/' || newPath === '/') {
        return { ok: false, error: '无效的路径' };
      }
      try {
        const sftp = await getSftp(active);
        await new Promise<void>((resolve, reject) =>
          sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()))
        );
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_READ_TEXT,
    async (_event, connId: string, path: string): Promise<SftpResult<string>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const sftp = await getSftp(active);
        const content = await new Promise<string>((resolve, reject) => {
          let data = '';
          const stream = sftp.createReadStream(path, { encoding: 'utf8' });
          stream.on('data', (chunk: string) => {
            data += chunk;
            // 限制读取大小（最大 2MB），防止内存溢出
            if (data.length > 2 * 1024 * 1024) {
              stream.destroy();
              reject(new Error('文件过大（>2MB），请使用下载功能'));
            }
          });
          stream.on('end', () => resolve(data));
          stream.on('error', reject);
        });
        return { ok: true, data: content };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.SFTP_WRITE_TEXT,
    async (_event, connId: string, path: string, content: string): Promise<SftpResult<null>> => {
      const active = connections.get(connId);
      if (!active) return { ok: false, error: 'SSH 连接未建立' };
      try {
        const sftp = await getSftp(active);
        await new Promise<void>((resolve, reject) => {
          const stream = sftp.createWriteStream(path, { encoding: 'utf8' });
          stream.on('close', resolve);
          stream.on('error', reject);
          stream.end(content);
        });
        return { ok: true, data: null };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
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
