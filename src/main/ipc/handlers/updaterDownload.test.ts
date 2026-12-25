import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DownloadTooSlowError,
  downloadInstallerFile,
  isTooSlow,
  parseContentRange,
  planByteRanges,
  type ByteRange,
  type DownloadFetch,
  type DownloadProgress,
  type DownloadTuning
} from './updaterDownload';

/** 确定性测试数据（内容随位置变化，写入错位会被 sha512 发现） */
function makePayload(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buffer[i] = (i * 31 + 7) & 0xff;
  return buffer;
}

function sha512Base64(data: Buffer): string {
  return createHash('sha512').update(data).digest('base64');
}

function parseRangeHeader(value: string | null | undefined): ByteRange | null {
  const match = /^bytes=(\d+)-(\d+)$/.exec(value ?? '');
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]) };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 快一点的调优（除慢速相关用例外，避免 12 秒探测窗口把测试拖住） */
const FAST_TUNING: Partial<DownloadTuning> = {
  chunkSize: 1024,
  concurrency: 4,
  slowWindowMs: 60_000
};

interface RangeFetchStats {
  requests: number;
  maxConcurrent: number;
  current: number;
}

/** 支持 Range 的 GitHub 式服务器桩：206 + Content-Range；可选模拟延迟与某块首次失败 */
function createRangeFetch(
  payload: Buffer,
  opts: { delayMs?: number; failStart?: number; failTimes?: number } = {}
): { fetchFn: DownloadFetch; stats: RangeFetchStats } {
  const stats: RangeFetchStats = { requests: 0, maxConcurrent: 0, current: 0 };
  let failLeft = opts.failTimes ?? 0;
  const fetchFn: DownloadFetch = async (_input, init) => {
    stats.requests++;
    const range = parseRangeHeader(new Headers(init?.headers).get('range'));
    if (!range) {
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.length) }
      });
    }
    stats.current++;
    stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.current);
    try {
      if (opts.delayMs) await delay(opts.delayMs);
      if (opts.failStart !== undefined && range.start === opts.failStart && failLeft > 0) {
        failLeft--;
        throw new Error('mock connection reset');
      }
      const body = new Uint8Array(payload.subarray(range.start, range.end + 1));
      return new Response(body, {
        status: 206,
        headers: {
          'content-range': `bytes ${range.start}-${range.end}/${payload.length}`,
          'content-length': String(body.length)
        }
      });
    } finally {
      stats.current--;
    }
  };
  return { fetchFn, stats };
}

/** 忽略 Range 的服务器桩（Gitee 式：收到 Range 也直接 200 回整包） */
function createPlainFetch(payload: Buffer, opts: { declaredLength?: number } = {}): DownloadFetch {
  return async () => {
    const length = opts.declaredLength ?? payload.length;
    return new Response(payload, {
      status: 200,
      headers: { 'content-length': String(length) }
    });
  };
}

/** 极慢的 Range 服务器桩：8 字节 / 10ms 地滴数据，用于触发慢速放弃 */
function createSlowFetch(payload: Buffer): DownloadFetch {
  return async (_input, init) => {
    const range = parseRangeHeader(new Headers(init?.headers).get('range'));
    if (!range) {
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.length) }
      });
    }
    const signal = init?.signal;
    let timer: NodeJS.Timeout | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let pos = range.start;
        const stop = (): void => {
          if (timer) clearInterval(timer);
          timer = null;
        };
        timer = setInterval(() => {
          if (pos > range.end) {
            stop();
            controller.close();
            return;
          }
          const next = payload.subarray(pos, Math.min(pos + 8, range.end + 1));
          pos += next.length;
          controller.enqueue(new Uint8Array(next));
        }, 10);
        const onAbort = (): void => {
          stop();
          try {
            controller.error(new Error('stream aborted'));
          } catch {
            // 流已关闭
          }
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      },
      cancel() {
        if (timer) clearInterval(timer);
        timer = null;
      }
    });
    return new Response(stream, {
      status: 206,
      headers: {
        'content-range': `bytes ${range.start}-${range.end}/${payload.length}`
      }
    });
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('parseContentRange', () => {
  it('解析合法 Content-Range', () => {
    expect(parseContentRange('bytes 0-2097151/97292281')).toEqual({
      start: 0,
      end: 2097151,
      total: 97292281
    });
    expect(parseContentRange('bytes 1024-2047/4096')).toEqual({
      start: 1024,
      end: 2047,
      total: 4096
    });
  });

  it('拒绝缺失 / 格式不符 / 越界区间', () => {
    for (const header of [
      null,
      undefined,
      '',
      'bytes */97292281',
      'bytes 0-10',
      'items 0-10/20',
      'bytes 10-5/20',
      'bytes 0-20/20',
      'bytes 0-10/0',
      'bytes 0.5-10/20'
    ]) {
      expect(parseContentRange(header), String(header)).toBeNull();
    }
  });
});

describe('planByteRanges', () => {
  it('按块切分并覆盖完整区间（尾块按总长截断）', () => {
    expect(planByteRanges(10, 4)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 9 }
    ]);
  });

  it('总长恰为块大小整数倍时不产生空块', () => {
    expect(planByteRanges(8, 4)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 }
    ]);
  });

  it('total 非法返回空数组，chunkSize 非法抛错', () => {
    expect(planByteRanges(0, 4)).toEqual([]);
    expect(planByteRanges(-1, 4)).toEqual([]);
    expect(() => planByteRanges(10, 0)).toThrow(/chunkSize/);
  });
});

describe('isTooSlow', () => {
  it('窗口未走完不判定（小文件与正常速度不误杀）', () => {
    expect(isTooSlow(11_999, 0, 12_000, 300 * 1024)).toBe(false);
  });

  it('窗口走完且平均速度低于阈值 → true；达到阈值 → false', () => {
    // 12 秒只收到 552KB（46KB/s）：低于 300KB/s 阈值
    expect(isTooSlow(12_000, 552 * 1024, 12_000, 300 * 1024)).toBe(true);
    // 12 秒收到 3MB（256KB/s）：仍低于阈值
    expect(isTooSlow(12_000, 3 * 1024 * 1024, 12_000, 300 * 1024)).toBe(true);
    // 12 秒收到 3.6MB（恰好 300KB/s）：不判慢
    expect(isTooSlow(12_000, 3_600 * 1024, 12_000, 300 * 1024)).toBe(false);
  });
});

describe('downloadInstallerFile', () => {
  let tempDir: string;
  let targetPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'yolen-updater-'));
    targetPath = join(tempDir, 'updates', 'YoLen-test-setup.exe');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('支持 Range 时并发分块下载，内容与 sha512 校验通过', async () => {
    const payload = makePayload(8 * 1024);
    const { fetchFn, stats } = createRangeFetch(payload, { delayMs: 15 });
    const progress: DownloadProgress[] = [];
    await downloadInstallerFile('https://github.com/x/y/releases/download/v0/exe', targetPath, {
      expectedSha512: sha512Base64(payload),
      fetchFn,
      tuning: FAST_TUNING,
      onProgress: (p) => progress.push(p)
    });

    expect(await readFile(targetPath)).toEqual(payload);
    // 8 块按 4 并发：应观察到真正的并行请求（大于 1）
    expect(stats.maxConcurrent).toBeGreaterThan(1);
    expect(stats.requests).toBeGreaterThanOrEqual(1 + 8);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[0].total).toBe(payload.length);
    expect(progress.every((p) => p.percent >= 0 && p.percent <= 100)).toBe(true);
  });

  it('分块请求失败：重试后成功且不重复计数进度', async () => {
    const payload = makePayload(4 * 1024);
    const { fetchFn, stats } = createRangeFetch(payload, { failStart: 1024, failTimes: 1 });
    await downloadInstallerFile('https://github.com/x/y/releases/download/v0/exe', targetPath, {
      expectedSha512: sha512Base64(payload),
      fetchFn,
      tuning: { ...FAST_TUNING, chunkSize: 1024, retries: 1 }
    });

    expect(await readFile(targetPath)).toEqual(payload);
    // 4 块 + 探测 1 次 + 失败重试 1 次
    expect(stats.requests).toBe(1 + 4 + 1);
  });

  it('某个分块重试耗尽：报错并删除半成品文件', async () => {
    const payload = makePayload(4 * 1024);
    const { fetchFn } = createRangeFetch(payload, { failStart: 1024, failTimes: 99 });
    await expect(
      downloadInstallerFile('https://github.com/x/y/releases/download/v0/exe', targetPath, {
        expectedSha512: sha512Base64(payload),
        fetchFn,
        tuning: { ...FAST_TUNING, retries: 0 }
      })
    ).rejects.toThrow(/mock connection reset/);
    expect(await exists(targetPath)).toBe(false);
  });

  it('站点不支持 Range（返回 200）：自动降级单流下载并校验通过', async () => {
    const payload = makePayload(3 * 1024);
    const fetchFn = createPlainFetch(payload);
    await downloadInstallerFile('https://gitee.com/x/y/releases/download/v0/exe', targetPath, {
      expectedSha512: sha512Base64(payload),
      fetchFn,
      tuning: FAST_TUNING
    });
    expect(await readFile(targetPath)).toEqual(payload);
  });

  it('单流下载被截断（实际字节少于 Content-Length）：报错并删除文件', async () => {
    const payload = makePayload(1024);
    const truncated = payload.subarray(0, 1000);
    const fetchFn: DownloadFetch = async () =>
      new Response(truncated, {
        status: 200,
        headers: { 'content-length': String(payload.length) }
      });
    await expect(
      downloadInstallerFile('https://gitee.com/x/y/releases/download/v0/exe', targetPath, {
        expectedSha512: sha512Base64(payload),
        fetchFn,
        tuning: FAST_TUNING
      })
    ).rejects.toThrow(/下载不完整/);
    expect(await exists(targetPath)).toBe(false);
  });

  it('sha512 不匹配：报错并删除文件', async () => {
    const payload = makePayload(2 * 1024);
    const { fetchFn } = createRangeFetch(payload);
    await expect(
      downloadInstallerFile('https://github.com/x/y/releases/download/v0/exe', targetPath, {
        expectedSha512: sha512Base64(makePayload(10)),
        fetchFn,
        tuning: { ...FAST_TUNING, chunkSize: 512 }
      })
    ).rejects.toThrow(/sha512 不匹配/);
    expect(await exists(targetPath)).toBe(false);
  });

  it('abortIfSlow=true：主通道过慢时放弃并抛 DownloadTooSlowError（清理文件）', async () => {
    const payload = makePayload(256);
    await expect(
      downloadInstallerFile('https://github.com/x/y/releases/download/v0/exe', targetPath, {
        expectedSha512: sha512Base64(payload),
        fetchFn: createSlowFetch(payload),
        abortIfSlow: true,
        tuning: {
          chunkSize: 256,
          concurrency: 1,
          slowWindowMs: 50,
          slowMinBytesPerSecond: 100 * 1024,
          timeoutMs: 60_000
        }
      })
    ).rejects.toBeInstanceOf(DownloadTooSlowError);
    expect(await exists(targetPath)).toBe(false);
  });

  it('abortIfSlow=false（最后一个候选）：慢速不放弃，最终下载完成', async () => {
    // 小块数据 + 较长的慢速窗口：不会触发「放弃」
    const payload = makePayload(64);
    await downloadInstallerFile('https://gitee.com/x/y/releases/download/v0/exe', targetPath, {
      expectedSha512: sha512Base64(payload),
      fetchFn: createSlowFetch(payload),
      abortIfSlow: false,
      tuning: {
        chunkSize: 64,
        concurrency: 1,
        slowWindowMs: 50,
        slowMinBytesPerSecond: 100 * 1024
      }
    });
    expect(await readFile(targetPath)).toEqual(payload);
  });
});
