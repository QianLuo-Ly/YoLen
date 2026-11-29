import { describe, expect, it, vi } from 'vitest';

/**
 * SFTP 传输取消登记表回归（runtime.ts）：
 * 取消器按连接存**集合**（批次级 + 单次传输级共存），最容易出错的是「注销」——
 * 一个取消器注销时不能顺带抹掉同连接的其它取消器（表现为「点取消没反应」）。
 */

vi.mock('electron', () => ({}));
vi.mock('../../lifecycle', () => ({ broadcastToAll: () => {} }));

import {
  forgetTransferCancel,
  isTransferCancelled,
  registerTransferCancel,
  requestTransferCancel,
  TransferCancelledError
} from './runtime';

describe('SFTP 传输取消登记', () => {
  it('没有进行中的传输时请求取消返回 false（幂等，不抛错）', () => {
    expect(requestTransferCancel('conn-none')).toBe(false);
    expect(requestTransferCancel('conn-none')).toBe(false);
  });

  it('登记后请求取消会调用取消器并返回 true', () => {
    const cancel = vi.fn();
    const unregister = registerTransferCancel('c1', cancel);
    expect(requestTransferCancel('c1')).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    unregister();
  });

  it('注销后不再命中（传输已结束，取消请求应落空而不是误伤下一条）', () => {
    const cancel = vi.fn();
    const unregister = registerTransferCancel('c2', cancel);
    unregister();
    expect(requestTransferCancel('c2')).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('同一连接上的多个取消器共存：请求取消时全部触发', () => {
    // 上传批次：批次级（置 guard，管文件间隙）+ 当前文件的传输级（中断 fastPut）
    const batchCancel = vi.fn();
    const transferCancel = vi.fn();
    const unregisterBatch = registerTransferCancel('c3', batchCancel);
    const unregisterTransfer = registerTransferCancel('c3', transferCancel);
    expect(requestTransferCancel('c3')).toBe(true);
    expect(batchCancel).toHaveBeenCalledTimes(1);
    expect(transferCancel).toHaveBeenCalledTimes(1);
    // 传输级注销（单文件传完）后，批次级仍在：间隙期取消不能落空
    unregisterTransfer();
    expect(requestTransferCancel('c3')).toBe(true);
    expect(batchCancel).toHaveBeenCalledTimes(2);
    unregisterBatch();
    expect(requestTransferCancel('c3')).toBe(false);
  });

  it('注销一个取消器不抹掉同连接的其它取消器', () => {
    const oldCancel = vi.fn();
    const newCancel = vi.fn();
    const unregisterOld = registerTransferCancel('c5', oldCancel);
    registerTransferCancel('c5', newCancel);
    unregisterOld();
    expect(requestTransferCancel('c5')).toBe(true);
    expect(newCancel).toHaveBeenCalledTimes(1);
    expect(oldCancel).not.toHaveBeenCalled();
  });

  it('单个取消器抛错不阻断其余取消器', () => {
    const ok = vi.fn();
    const unregisterBad = registerTransferCancel('c6', () => {
      throw new Error('boom');
    });
    registerTransferCancel('c6', ok);
    expect(requestTransferCancel('c6')).toBe(true);
    expect(ok).toHaveBeenCalledTimes(1);
    unregisterBad();
  });

  it('连接销毁时清理登记，取消请求落空', () => {
    const cancel = vi.fn();
    registerTransferCancel('c4', cancel);
    forgetTransferCancel('c4');
    expect(requestTransferCancel('c4')).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('取消错误可被识别（与真实 IO 失败区分）', () => {
    expect(isTransferCancelled(new TransferCancelledError('上传 report.txt'))).toBe(true);
    expect(isTransferCancelled(new Error('channel closed'))).toBe(false);
    expect(isTransferCancelled(undefined)).toBe(false);
    expect(new TransferCancelledError('下载 a.bin').message).toBe('下载 a.bin 已取消');
  });
});
