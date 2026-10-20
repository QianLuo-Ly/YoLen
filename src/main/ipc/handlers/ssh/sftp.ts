import { dialog } from 'electron';
import { basename } from 'path';
import type { SFTPWrapper } from 'ssh2';
import { joinRemotePath } from '@shared/utils';
import type { SftpItem, SftpProgress } from '@shared/types';
import { reportProgress, withTimeout, type ActiveSsh } from './runtime';

/**
 * SFTP 通道与文件传输：通道惰性建立、目录列举、上传（含同名覆盖确认）、下载。
 * 通道建立与通道关闭的归属差异在这里最明显：通道惰性挂在连接上由 runtime 的连接表持有，
 * 传输过程（进度节流 / 无活动超时 / 覆盖确认）自成一套，与 IPC 参数校验无关。
 */

/** 获取（惰性建立）SFTP 通道；并发操作共用同一次建立（缓存 in-flight promise，
 *  避免每次操作各自开一条 sftp 通道；失败清缓存，下次操作可重试） */
export function getSftp(active: ActiveSsh): Promise<SFTPWrapper> {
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
export function sftpList(active: ActiveSsh, path: string): Promise<SftpItem[]> {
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
 * 上传前预检同名文件（stat 远端目标路径），返回会被覆盖的条目名。
 *
 * 为什么需要：`sftp.fastPut` 默认 `w` 模式直接截断覆盖，往生产目录拖一个同名文件
 * 就是不可逆的数据丢失，而接口本身没有任何覆盖开关或冲突提示。
 */
export async function findUploadConflicts(
  active: ActiveSsh,
  remoteDir: string,
  localPaths: string[]
): Promise<string[]> {
  const sftp = await getSftp(active);
  const conflicts: string[] = [];
  for (const localPath of localPaths) {
    const name = basename(localPath);
    const remotePath = joinRemotePath(remoteDir || '/', name);
    const exists = await new Promise<boolean>((resolve) => {
      sftp.stat(remotePath, (err) => resolve(!err));
    });
    if (exists) conflicts.push(name);
  }
  return conflicts;
}

/**
 * 同名覆盖二次确认（原生对话框）：覆盖不可逆，必须在写入前让用户看见文件清单。
 * 返回 false 表示用户取消，调用方应直接结束且不上传任何文件。
 */
export async function confirmOverwrite(conflicts: string[]): Promise<boolean> {
  if (conflicts.length === 0) return true;
  const shown = conflicts.slice(0, 20);
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['取消', '覆盖'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: '目标目录已存在同名文件',
    message: `将覆盖 ${conflicts.length} 个已存在的文件，覆盖后无法恢复`,
    detail:
      shown.join('\n') + (conflicts.length > shown.length ? `\n…等 ${conflicts.length} 个` : '')
  });
  return response === 1;
}

/**
 * 上传一批本地文件到远程目录（fastPut 逐文件，进度按块上报）。
 * 对话框选择 + 拖拽直传共用此实现。
 */
export async function uploadLocalPaths(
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

/** 下载远程文件到已选定的本地路径（进度与上传对称：按块上报 + 收尾帧强制补发） */
export async function downloadToLocal(
  active: ActiveSsh,
  connId: string,
  remotePath: string,
  localPath: string
): Promise<void> {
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
          localPath,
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
}
