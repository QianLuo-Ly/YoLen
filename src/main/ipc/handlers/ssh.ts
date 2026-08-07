import { dialog, ipcMain, type WebContents } from 'electron';
import { basename } from 'path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { joinRemotePath, messageOf } from '@shared/utils';
import { isTrustedSender } from '../trust';
import {
  IpcChannels,
  type SshConnectResult,
  type SshConnectionConfig,
  type SshEvent,
  type SftpItem,
  type SftpResult
} from '@shared/types';

/** 活动 SSH 连接（client + 惰性 shell/sftp，按连接 id 管理） */
interface ActiveSsh {
  client: Client;
  shell?: ClientChannel;
  sftp?: SFTPWrapper;
}

const connections = new Map<string, ActiveSsh>();

/** 向发起窗口推送 SSH 会话事件 */
function emit(target: WebContents, connId: string, type: SshEvent['type'], data?: string): void {
  if (target.isDestroyed()) return;
  target.send(IpcChannels.SSH_EVENT, { connId, type, data, time: Date.now() } satisfies SshEvent);
}

/** 建立 SSH 连接（promise 化：ready 成功 / error 失败） */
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
    if (config.authType === 'privateKey' && config.privateKey.trim()) {
      connConfig.privateKey = config.privateKey;
      if (config.password) connConfig.passphrase = config.password;
    } else {
      connConfig.password = config.password;
    }
    client.once('ready', () => resolve(client));
    client.once('error', (err) => reject(err instanceof Error ? err : new Error(String(err))));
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
 * SSH 远程终端 + SFTP handler。
 * 连接常驻主进程（Map<connId, ActiveSsh>），shell 输出通过 ssh:event 推送；
 * 上传/下载走主进程原生对话框选择本地路径（sandbox 渲染层无文件系统访问）。
 */
export function registerSshHandlers(): void {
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
          if (connections.get(config.id)?.client === client) {
            connections.delete(config.id);
          }
        });
        // ready 之后的运行时错误（如网络断开）由 close 收尾清理
        client.on('error', () => {
          /* 忽略，close 事件负责清理 */
        });
        connections.set(config.id, { client });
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
        // 关闭旧会话
        try {
          active.shell?.destroy();
        } catch {
          /* 忽略 */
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
      // setWindow(rows, cols, heightPx, widthPx)：像素按常用字符尺寸估算
      connections.get(connId)?.shell?.setWindow(rows, cols, rows * 16, cols * 8);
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
        const sftp = await getSftp(active);
        let uploaded = 0;
        for (const localPath of filePaths) {
          const remotePath = joinRemotePath(remoteDir || '/', basename(localPath));
          await new Promise<void>((resolve, reject) => {
            sftp.fastPut(localPath, remotePath, (err) => (err ? reject(err) : resolve()));
          });
          uploaded += 1;
        }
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
        await new Promise<void>((resolve, reject) => {
          sftp.fastGet(remotePath, filePath, (err) => (err ? reject(err) : resolve()));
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
}
