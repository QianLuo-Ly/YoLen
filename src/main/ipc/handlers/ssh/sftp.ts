import { dialog } from 'electron';
import { basename } from 'path';
import { unlink } from 'fs/promises';
import type { SFTPWrapper } from 'ssh2';
import { joinRemotePath } from '@shared/utils';
import type { SftpItem, SftpProgress } from '@shared/types';
import {
  isTransferCancelled,
  registerTransferCancel,
  reportProgress,
  TransferCancelledError,
  withTimeout,
  type ActiveSsh
} from './runtime';

/**
 * SFTP 通道与文件传输：通道惰性建立、目录列举、上传（含同名覆盖确认）、下载。
 * 通道建立与通道关闭的归属差异在这里最明显：通道惰性挂在连接上由 runtime 的连接表持有，
 * 传输过程（进度节流 / 无活动超时 / 覆盖确认 / 用户取消）自成一套，与 IPC 参数校验无关。
 */

/** 上传结果：逐文件容错（单个失败不中止整批），failed 携带失败清单给 UI */
export interface SftpUploadResult {
  uploaded: number;
  failed: Array<{ name: string; error: string }>;
  /** 用户中途取消（已完成的文件保留，剩余文件不再尝试） */
  cancelled?: boolean;
}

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
            // 通道可能被服务端单独关闭（底层 client 仍活着）：缓存里的死通道
            // 会让后续所有操作持续失败，必须失效缓存以便下次重建
            sftp.once('close', () => {
              if (active.sftp === sftp) active.sftp = undefined;
              // 缓存的 promise resolve 的就是这条通道，必须一并失效：
              // 只清 active.sftp 的话，getSftp 会继续返回已 resolve 的死通道 promise，
              // 后续 readdir/fastPut 全部「channel closed」且永不重建（连接级销毁才会清 sftpPromise）
              if (active.sftpPromise) active.sftpPromise = undefined;
            });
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

/** 传输取消信号（同一批次内共享：一旦用户取消，剩余文件不再尝试） */
interface TransferGuard {
  cancelRequested: boolean;
}

/**
 * 可取消的传输包装。
 *
 * ssh2 的 fastPut / fastGet **没有 abort 接口**——取消只能关闭 SFTP 通道（待处理请求随通道关闭失败），
 * 并主动 reject 外层 promise 让 UI 立刻拿到结果，不必等满 30s 无活动超时。
 * 通道关闭后 getSftp 的 close 回调会失效缓存，下一次操作自动重建通道。
 * 代价：同连接上并行进行的其他 SFTP 操作会一并失败——面板 busy 互斥下实际不存在这种并行。
 */
async function withTransferCancel<T>(
  active: ActiveSsh,
  connId: string,
  what: string,
  guard: TransferGuard,
  build: (notifyActivity: () => void) => Promise<T>
): Promise<T> {
  let rejectCancel: ((error: Error) => void) | undefined;
  const cancelSignal = new Promise<never>((_resolve, reject) => {
    rejectCancel = reject;
  });
  const unregister = registerTransferCancel(connId, () => {
    guard.cancelRequested = true;
    rejectCancel?.(new TransferCancelledError(what));
    // 断通道停掉底层传输（ssh2 无中止接口，这是唯一能真正让远端停止发送的手段）
    active.sftp?.end();
    active.sftp = undefined;
    active.sftpPromise = undefined;
  });
  try {
    return await Promise.race([withTimeout(build, what), cancelSignal]);
  } finally {
    unregister();
  }
}

/**
 * 静默删除远程残留文件。
 * 取消会关闭旧通道，因此不能复用调用方手里的 sftp 引用——必须经 getSftp 重新取（必要时重建）。
 * 清理失败一律忽略：残留 .yolen-part 不影响目标文件，下次同名上传会覆盖它。
 */
async function unlinkRemoteQuietly(active: ActiveSsh, remotePath: string): Promise<void> {
  try {
    const sftp = await getSftp(active);
    await new Promise<void>((resolve) => sftp.unlink(remotePath, () => resolve()));
  } catch {
    // 清理失败不影响主流程
  }
}

/**
 * 上传一批本地文件到远程目录（fastPut 逐文件，进度按块上报）。
 * 对话框选择 + 拖拽直传共用此实现。
 *
 * 健壮性：单个文件失败不中止整批（此前第 N 个 reject 会丢掉整批的已完成计数）；
 * 传输写入临时名，成功后 rename 到目标名——中断不留半截目标文件
 * （fastPut 'w' 模式会先截断原文件，失败残留等于把原文件破坏掉）。
 */
export async function uploadLocalPaths(
  active: ActiveSsh,
  connId: string,
  remoteDir: string,
  localPaths: string[]
): Promise<SftpUploadResult> {
  const sftp = await getSftp(active);
  const result: SftpUploadResult = { uploaded: 0, failed: [] };
  // 取消信号整批共享：用户取消 = 中止整批，而不是把剩余文件逐个试完再报一堆失败
  const guard: TransferGuard = { cancelRequested: false };
  /**
   * 批次级取消器：每个文件只在 fastPut 期间登记「单次传输」取消器，
   * 文件之间的收尾（stat / rename / 备份回滚）那段间隙没有取消器可命中——
   * 进度条还停在 100%，用户点取消却得到「没有进行中的传输」，批次继续传下一个文件。
   * 这里常驻一个只置 guard 的取消器（不断通道：间隙期还要用通道做清理），
   * 让整批存活期内「取消」永远有响应。
   */
  const unregisterBatch = registerTransferCancel(connId, () => {
    guard.cancelRequested = true;
  });
  try {
    for (const localPath of localPaths) {
      if (guard.cancelRequested) break;
      const name = basename(localPath);
      const remotePath = joinRemotePath(remoteDir || '/', name);
      const partPath = `${remotePath}.yolen-part`;
      // 进度事件：fastPut 的 step 回调按传输块上报（transferred/chunk/total）
      const onProgress: SftpProgress = {
        kind: 'upload',
        fileName: name,
        transferred: 0,
        total: 0
      };
      try {
        // 无活动超时：step 有进度即重置计时（慢速大文件传输不被 30s 固定超时误杀）
        await withTransferCancel(
          active,
          connId,
          `上传 ${name}`,
          guard,
          (notifyActivity) =>
            new Promise<void>((resolve, reject) => {
              sftp.fastPut(
                localPath,
                partPath,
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
            })
        );
        // fastPut 刚完成、用户已点取消：不再做 rename 收尾（与「传输中被取消」语义一致——
        // 本次文件不落地，part 丢弃），否则会出现「点了取消却多出一个文件」
        if (guard.cancelRequested) {
          await unlinkRemoteQuietly(active, partPath);
          break;
        }
        // 覆盖语义（已过用户确认）：先把旧目标 rename 成备份名（而非直接 unlink），
        // 再 rename part 到目标位。这样任何时刻「目标或备份」至少有一个持有旧数据——
        // 若 rename part 中途失败，可从备份回滚，避免「先删后改」窗口里旧文件彻底丢失。
        const bakPath = `${remotePath}.yolen-bak`;
        const existed = await new Promise<boolean>((resolve) => {
          sftp.stat(remotePath, (err) => resolve(!err));
        });
        if (existed) {
          // 清理上次崩溃可能残留的旧备份，再备份当前目标
          await new Promise<void>((resolve) => sftp.unlink(bakPath, () => resolve()));
          await new Promise<void>((resolve, reject) =>
            sftp.rename(remotePath, bakPath, (err) => (err ? reject(err) : resolve()))
          );
        }
        try {
          await new Promise<void>((resolve, reject) =>
            sftp.rename(partPath, remotePath, (err) => (err ? reject(err) : resolve()))
          );
          // 新文件已就位，删除备份（失败不影响本次上传成功，仅残留备份）
          if (existed) await new Promise<void>((resolve) => sftp.unlink(bakPath, () => resolve()));
          result.uploaded += 1;
        } catch (renameError) {
          // part→目标失败：若有备份则回滚，恢复覆盖前的原文件
          if (existed) {
            const rolledBack = await new Promise<boolean>((resolve) =>
              sftp.rename(bakPath, remotePath, (err) => resolve(!err))
            );
            if (!rolledBack) {
              // 回滚也失败：保留备份供用户手动恢复，绝不删除
              console.error(`[sftp] 覆盖 ${name} 失败且回滚失败，旧文件备份于 ${bakPath}`);
            }
          }
          throw renameError;
        }
      } catch (error) {
        // 通道可能已被取消动作关闭：清理必须经 getSftp 重新取通道（见 unlinkRemoteQuietly）
        await unlinkRemoteQuietly(active, partPath);
        // 取消：不计入 failed（用户主动中止不是错误），中止整批
        if (guard.cancelRequested || isTransferCancelled(error)) break;
        result.failed.push({ name, error: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    unregisterBatch();
  }
  if (guard.cancelRequested) result.cancelled = true;
  return result;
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
  try {
    await withTransferCancel(
      active,
      connId,
      `下载 ${fileName}`,
      { cancelRequested: false },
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
        })
    );
  } catch (error) {
    // 清理本地半截文件：不删的话与完整下载无法区分，用户会误当成有效数据
    await unlink(localPath).catch(() => undefined);
    throw error;
  }
}
