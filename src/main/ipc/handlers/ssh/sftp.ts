import { dialog } from 'electron';
import { basename } from 'path';
import { rename, unlink } from 'fs/promises';
import type { SFTPWrapper } from 'ssh2';
import { joinRemotePath, messageOf } from '@shared/utils';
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

/** 远端文件存在性判定结果：存在 / 不存在 / 无法判定（权限错、连接错等） */
export type SftpFileState = 'exists' | 'missing' | 'error';

/** SFTP 表示「不存在」的错误码与文案（ssh2 各版本可能给 code 或仅给消息） */
const NOT_FOUND_CODES = new Set(['ENOENT', 'SSH_FX_NO_SUCH_FILE']);
const NOT_FOUND_MSG = /ENOENT|SSH_FX_NO_SUCH_FILE|no such file or directory/i;

/**
 * 区分远端路径「不存在」与「stat 失败」，避免把权限错/瞬时网络错当成无冲突而直接覆盖。
 * @param sftp 已建立的 SFTP 通道
 * @param path 待判定的远端路径
 * @returns 存在 / 明确不存在（ENOENT、SSH_FX_NO_SUCH_FILE）/ 其它错误则 reject
 */
export function sftpFileExists(sftp: SFTPWrapper, path: string): Promise<SftpFileState> {
  return new Promise<SftpFileState>((resolve, reject) => {
    sftp.stat(path, (err) => {
      if (!err) return resolve('exists');
      const code = (err as NodeJS.ErrnoException).code;
      if (
        (typeof code === 'string' && NOT_FOUND_CODES.has(code)) ||
        NOT_FOUND_MSG.test(messageOf(err))
      ) {
        return resolve('missing');
      }
      reject(err);
    });
  });
}

/**
 * 上传前预检同名文件（stat 远端目标路径），返回会被覆盖的条目名。
 *
 * 为什么需要：`sftp.fastPut` 默认 `w` 模式直接截断覆盖，往生产目录拖一个同名文件
 * 就是不可逆的数据丢失，而接口本身没有任何覆盖开关或冲突提示。stat 出错时直接上抛，
 * 防止绕过覆盖确认。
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
    const state = await sftpFileExists(sftp, remotePath);
    if (state === 'exists') conflicts.push(name);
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
      const rawPath = joinRemotePath(remoteDir || '/', name);
      // 进度事件：fastPut 的 step 回调按传输块上报（transferred/chunk/total）
      const onProgress: SftpProgress = {
        kind: 'upload',
        fileName: name,
        transferred: 0,
        total: 0
      };
      let partPath = '';
      try {
        // 符号链接必须解析到真实文件再替换，否则 rename 会搬走链接本身、把它变成普通文件
        const targetPath = await resolveWriteTarget(sftp, rawPath);
        partPath = `${targetPath}.yolen-part`;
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
        // 覆盖语义（已过用户确认）：与文本写入共用原子替换 + 备份回滚实现
        await commitPart(active, sftp, partPath, targetPath);
        result.uploaded += 1;
      } catch (error) {
        // 通道可能已被取消动作关闭：清理必须经 getSftp 重新取通道（见 unlinkRemoteQuietly）
        if (partPath) await unlinkRemoteQuietly(active, partPath);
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
  // 先落到同目录临时文件，成功后再替换目标：localPath 来自「保存」对话框，
  // 用户完全可能选一个已存在的文件覆盖保存——此前失败的下载会无条件 unlink(localPath)，
  // 把用户原有的本地文件一起删掉。临时文件方案下，目标文件在任何时刻都不被触碰。
  const partPath = `${localPath}.yolen-part-${process.pid}-${Date.now()}`;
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
    // 下载完成才替换目标（Node 的 rename 在 Windows 上同样覆盖已存在文件）
    await rename(partPath, localPath);
  } catch (error) {
    // 只清本次的临时文件：用户原有的目标文件从未被写入，不能在这里删
    await unlink(partPath).catch(() => undefined);
    throw error;
  }
}

/** sftp 回调 API 的 Promise 化（rename 是原子替换的关键步骤，失败必须能上抛） */
function remoteRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise<void>((resolve, reject) =>
    sftp.rename(from, to, (err) => (err ? reject(err) : resolve()))
  );
}

/** 静默删除（不重建通道，仅用于同一条活的 sftp 通道上的备份清理） */
function quietUnlink(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise<void>((resolve) => sftp.unlink(path, () => resolve()));
}

/**
 * 解析符号链接的真实目标路径。
 *
 * 为什么必须解析：原子替换 = `rename(目标 → 备份)` + `rename(part → 目标)`，而对符号链接来说
 * 前者搬走的是**链接本身**，后者会在链接位置放一个普通文件——nginx
 * `sites-enabled/x -> sites-available/x` 这类场景会「保存成功但配置不生效」，链接与真实
 * 文件的关系、权限、属主一并丢失。因此 part/备份/替换都做在真实文件上，链接本身保持不动。
 * 解析失败或链过长时一律抛错，绝不返回可能是链接的 current（否则 rename 仍会破坏链接）。
 */
async function resolveWriteTarget(sftp: SFTPWrapper, remotePath: string): Promise<string> {
  let current = remotePath;
  // 链中链逐层解析；上限防环
  for (let depth = 0; depth < 8; depth++) {
    const stats = await new Promise<{ isSymbolicLink: () => boolean } | null>((resolve, reject) => {
      sftp.lstat(current, (err, attr) => {
        if (err) {
          if (
            NOT_FOUND_MSG.test(messageOf(err)) ||
            NOT_FOUND_CODES.has(String((err as NodeJS.ErrnoException).code))
          ) {
            return resolve(null); // 目标尚不存在，直接写新文件
          }
          return reject(err);
        }
        resolve(attr);
      });
    });
    if (!stats?.isSymbolicLink()) return current;
    const linkTarget = await new Promise<string>((resolve, reject) => {
      sftp.readlink(current, (err, target) => (err ? reject(err) : resolve(target)));
    });
    if (linkTarget.startsWith('/')) {
      current = linkTarget;
    } else {
      const slash = current.lastIndexOf('/');
      current = joinRemotePath(slash > 0 ? current.slice(0, slash) : '/', linkTarget);
    }
  }
  throw new Error(`符号链接层级过深或存在循环（${remotePath}），已中止写入以保护链接`);
}

/**
 * 将已写好的 part 原子替换到真实目标路径（含旧目标备份与失败回滚）。
 * 上传与文本写入共用本实现，避免两份 part/备份/回滚逻辑漂移。
 * 约束：partPath 与 targetPath 必须同目录；stat 非「不存在」错误一律上抛，不按覆盖处理。
 */
async function commitPart(
  active: ActiveSsh,
  sftp: SFTPWrapper,
  partPath: string,
  targetPath: string
): Promise<void> {
  const bakPath = `${targetPath}.yolen-bak`;
  let state: SftpFileState | undefined;
  // backedUp = 旧目标确实已被改名到备份位。只有这时才谈得上「回滚」，
  // 否则备份步骤本身失败时目标还在原地，回滚会把一个不存在的 bak 当成旧文件
  let backedUp = false;
  try {
    state = await sftpFileExists(sftp, targetPath);
    if (state === 'exists') {
      // 清理上次中断残留的旧备份，再把当前目标改名成备份（不直接删）
      await quietUnlink(sftp, bakPath);
      await remoteRename(sftp, targetPath, bakPath);
      backedUp = true;
    }
    await remoteRename(sftp, partPath, targetPath);
  } catch (error) {
    if (backedUp) {
      const rolledBack = await remoteRename(sftp, bakPath, targetPath).then(
        () => true,
        () => false
      );
      if (!rolledBack) {
        // 回滚也失败：保留备份供用户手动恢复，绝不删除
        console.error(`[sftp] 覆盖 ${targetPath} 失败且回滚失败，旧文件备份于 ${bakPath}`);
      }
    }
    await unlinkRemoteQuietly(active, partPath);
    throw error;
  }
  // 新文件已就位，删除备份（失败仅残留备份，不影响本次写入成功）
  if (state === 'exists') await quietUnlink(sftp, bakPath);
}

/**
 * 原子写远端文本文件：先写 `.yolen-part`，再经 `.yolen-bak` 备份替换，任一步失败都回滚。
 * 任何时刻「目标或备份」至少有一份完整数据；符号链接本身保持不动。
 */
export async function writeRemoteFile(
  active: ActiveSsh,
  remotePath: string,
  content: string
): Promise<void> {
  const sftp = await getSftp(active);
  // 写真实文件而不是链接本身（见 resolveWriteTarget 的说明）
  const targetPath = await resolveWriteTarget(sftp, remotePath);
  const partPath = `${targetPath}.yolen-part`;
  let stream: ReturnType<SFTPWrapper['createWriteStream']> | undefined;
  try {
    // 无活动超时：写流有数据写出（drain）即重置计时；挂起时销毁流并报错
    await withTimeout(
      (notifyActivity) =>
        new Promise<void>((resolve, reject) => {
          stream = sftp.createWriteStream(partPath, { encoding: 'utf8' });
          stream.on('drain', notifyActivity);
          stream.on('close', resolve);
          stream.on('error', reject);
          stream.end(content);
        }),
      '写入文件',
      () => stream?.destroy()
    );
  } catch (error) {
    await unlinkRemoteQuietly(active, partPath);
    throw error;
  }
  await commitPart(active, sftp, partPath, targetPath);
}
