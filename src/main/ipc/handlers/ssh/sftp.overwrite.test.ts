import { basename } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * SFTP 覆盖上传回滚回归：覆盖同名文件时若 part→目标 的 rename 失败，
 * 必须把备份回滚到目标位，绝不能出现「旧目标已删、新文件未落」的数据丢失窗口。
 *
 * 假 SFTPWrapper 用内存文件表模拟 stat/unlink/rename/fastPut；reportProgress 用空 target 吞掉。
 */

vi.mock('./runtime', () => ({
  reportProgress: () => {},
  withTimeout: (fn: (notify: () => void) => unknown) => fn(() => {}),
  notifyActivity: () => {},
  // 取消通道：本文件只验证覆盖回滚，取消登记用空实现；取消语义由 runtime 的单测覆盖
  registerTransferCancel: () => () => {},
  isTransferCancelled: (error: unknown) =>
    error instanceof Error && error.name === 'TransferCancelledError',
  TransferCancelledError: class TransferCancelledError extends Error {
    constructor(what: string) {
      super(`${what} 已取消`);
      this.name = 'TransferCancelledError';
    }
  }
}));
vi.mock('electron', () => ({ dialog: {} }));

import { uploadLocalPaths } from './sftp';

/** 内存文件表 + 一次性 rename 失败（failOnceTo：仅第一次 rename 到该路径时失败） */
function fakeSftp(files: Set<string>, failOnceTo: string | null) {
  let failArmed = failOnceTo !== null;
  return {
    stat(path: string, cb: (e: Error | null) => void) {
      cb(files.has(path) ? null : new Error('ENOENT'));
    },
    unlink(path: string, cb: (e: Error | null) => void) {
      files.delete(path);
      cb(null);
    },
    rename(from: string, to: string, cb: (e: Error | null) => void) {
      if (failArmed && to === failOnceTo) {
        failArmed = false; // 只失败一次，后续（回滚）放行
        return cb(new Error('rename failed'));
      }
      if (files.delete(from)) files.add(to);
      cb(null);
    },
    fastPut(_local: string, remote: string, _opts: unknown, cb: (e: Error | null) => void) {
      files.add(remote);
      cb(null);
    }
  };
}

function fakeActive(sftp: ReturnType<typeof fakeSftp>) {
  return { sftp, target: {} } as never;
}

describe('uploadLocalPaths 覆盖回滚', () => {
  it('part→目标 rename 失败时，回滚备份恢复旧文件、清掉 part、记录失败', async () => {
    const target = '/uploads/report.txt';
    const part = `${target}.yolen-part`;
    const bak = `${target}.yolen-bak`;
    const files = new Set<string>([target]); // 旧目标存在

    // 让「part→目标」这一步失败（备份 rename 到 bak 仍成功）
    const sftp = fakeSftp(files, target);
    const result = await uploadLocalPaths(fakeActive(sftp), 'c1', '/uploads', [
      '/local/report.txt'
    ]);

    expect(result.uploaded).toBe(0);
    expect(result.failed).toHaveLength(1);
    // 旧文件必须恢复到目标位，不能丢失
    expect(files.has(target)).toBe(true);
    // part 必须清理，备份必须回滚后不残留
    expect(files.has(part)).toBe(false);
    expect(files.has(bak)).toBe(false);
    expect(basename(target)).toBe('report.txt');
  });

  it('正常覆盖：新文件就位后删除备份，目标保留新内容', async () => {
    const target = '/uploads/report.txt';
    const files = new Set<string>([target]);
    const sftp = fakeSftp(files, null);

    const result = await uploadLocalPaths(fakeActive(sftp), 'c1', '/uploads', [
      '/local/report.txt'
    ]);

    expect(result.uploaded).toBe(1);
    expect(files.has(target)).toBe(true);
    expect(files.has(`${target}.yolen-bak`)).toBe(false);
    expect(files.has(`${target}.yolen-part`)).toBe(false);
  });
});
