import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { messageOf } from '@shared/utils';

/**
 * 安装包下载实现：GitHub 主通道走 Range 分块并发 + 慢速放弃，其余通道走单流整包。
 *
 * 背景（2026-12-24 本机实测，国内直连）：
 * - GitHub Release 资产单连接仅 ~46 KB/s（92MB 要 35 分钟），但支持 HTTP Range，
 *   8 并发分块总吞吐提升一个数量级（实测 ~0.9 MB/s）——慢在单连接限速而非链路全断；
 * - Gitee 备用通道 ~2 MB/s 但不支持 Range（忽略 Range 头直接 200 回整包），只能单流；
 * - 旧逻辑只在「20 秒无响应头 / 报错」时回退备用：GitHub「能连上但龟速」永远触发不了，
 *   下载卡在慢通道上出不来。因此给「还有备用候选」的通道加慢速探测：从首字节起满一个
 *   窗口后平均速度仍低于阈值即主动放弃，交回上层 `downloadUpdate` 回退下一候选；
 *   最后一个候选不启用（否则慢网络下两个候选都被放弃，用户什么都没了）。
 *
 * 约束：
 * - 请求统一走调用方注入的 fetch（生产为 main/proxy.ts 的 proxyFetch，继承代理配置）；
 * - 不带任何 Electron 依赖，便于 Vitest 注入桩函数直接测分块 / 重试 / 慢速放弃；
 * - 每块失败最多重试 `retries` 次；任一块彻底失败 → 整体失败（上层回退下一候选），
 *   并立即中止其余在途块，避免回退后旧通道继续占带宽；
 * - 失败路径必删半成品文件（宁可重下也不留残留）；下载完成在这里做 sha512 完整性校验；
 * - 超时语义与旧实现一致：响应头 20 秒 / 空闲 5 分钟 / 整体 30 分钟。
 */

/** 出网函数签名（与 proxyFetch 兼容；单测注入桩） */
export type DownloadFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** 进度回调（已按 ≥100ms 节流，调用方可直接转发 IPC） */
export interface DownloadProgress {
  received: number;
  total: number;
  percent: number;
}

export interface DownloadTuning {
  /** 分块大小：2MB（小请求开销与各连接速度不均之间的折中） */
  chunkSize: number;
  /** 并发连接数 */
  concurrency: number;
  /** 慢速探测窗口：从收到首字节起计时 */
  slowWindowMs: number;
  /** 窗口走完时平均速度低于此值即判慢（字节/秒） */
  slowMinBytesPerSecond: number;
  /** 每块失败后的重试次数（不含首次） */
  retries: number;
  /** 整体下载超时 */
  timeoutMs: number;
  /** 等响应头超时（含每块 Range 请求；主通道不可达时尽快回退备用） */
  responseTimeoutMs: number;
  /** 空闲超时：连续无数据到达（慢速下载不误杀） */
  idleTimeoutMs: number;
}

export const DEFAULT_DOWNLOAD_TUNING: DownloadTuning = {
  chunkSize: 2 * 1024 * 1024,
  concurrency: 8,
  slowWindowMs: 12_000,
  slowMinBytesPerSecond: 300 * 1024,
  retries: 2,
  timeoutMs: 30 * 60 * 1000,
  responseTimeoutMs: 20_000,
  idleTimeoutMs: 5 * 60 * 1000
};

export interface DownloadInstallerOptions {
  /** 期望的 sha512（base64，来自 version.json；与下载地址同源，最终信任锚在清单来源） */
  expectedSha512: string;
  /** 出网函数（生产传 proxyFetch） */
  fetchFn: DownloadFetch;
  onProgress?: (progress: DownloadProgress) => void;
  /** 是否启用慢速放弃（仅「后面还有备用候选」时为 true） */
  abortIfSlow?: boolean;
  /** 覆盖默认调优（单测用） */
  tuning?: Partial<DownloadTuning>;
}

/** 安装包总长硬上限：1GB（正常安装包 ~100MB；防止无上限 Content-Range total 构造巨量区间数组冻住主进程） */
export const MAX_DOWNLOAD_TOTAL_BYTES = 1024 * 1024 * 1024;

/**
 * 流式读取响应体并设置累计字节上限；超限即取消读取并抛错。
 * @param body 响应体字节流（可为空）
 * @param maxBytes 允许的最大累计字节数
 * @param label 超限错误里的资源名称
 * @returns 读取到的字节；超过上限抛 Error
 */
export async function readLimitedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label = '响应体'
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限，已拒绝`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

/** Content-Range 解析结果（如 `bytes 0-2097151/97292281`） */
export interface ContentRange {
  start: number;
  end: number;
  total: number;
}

/** 解析 Content-Range；格式不符 / 区间非法 / 总长未知或超上限时返回 null */
export function parseContentRange(header: string | null | undefined): ContentRange | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every((n) => Number.isSafeInteger(n))) return null;
  if (total <= 0 || total > MAX_DOWNLOAD_TOTAL_BYTES || start > end || end >= total) return null;
  return { start, end, total };
}

/** 分块区间（闭区间，与 HTTP Range 一致） */
export interface ByteRange {
  start: number;
  end: number;
}

/** 把 [0, total) 切成不超过 chunkSize 的闭区间列表；total 非法或超上限返回空数组 */
export function planByteRanges(total: number, chunkSize: number): ByteRange[] {
  if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_DOWNLOAD_TOTAL_BYTES) return [];
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new Error('chunkSize 必须为正整数');
  }
  const ranges: ByteRange[] = [];
  for (let start = 0; start < total; start += chunkSize) {
    ranges.push({ start, end: Math.min(start + chunkSize, total) - 1 });
  }
  return ranges;
}

/**
 * 慢速判定（纯函数）：探测窗口走完（elapsedMs >= windowMs）且平均速度低于阈值 → true。
 * 用整数交叉相乘避免浮点误差；窗口未走完一律不判定（小文件 / 正常速度不误杀）。
 */
export function isTooSlow(
  elapsedMs: number,
  receivedBytes: number,
  windowMs: number,
  minBytesPerSecond: number
): boolean {
  if (elapsedMs < windowMs) return false;
  return receivedBytes * 1000 < minBytesPerSecond * elapsedMs;
}

/** 慢速放弃的错误类型（上层据此写可读原因并从候选列表回退） */
export class DownloadTooSlowError extends Error {
  readonly bytesPerSecond: number;
  readonly thresholdBytesPerSecond: number;

  constructor(bytesPerSecond: number, thresholdBytesPerSecond: number) {
    super(
      `下载速度过慢（平均 ${Math.round(bytesPerSecond / 1024)} KB/s，低于 ${Math.round(
        thresholdBytesPerSecond / 1024
      )} KB/s 阈值），已放弃该通道`
    );
    this.name = 'DownloadTooSlowError';
    this.bytesPerSecond = bytesPerSecond;
    this.thresholdBytesPerSecond = thresholdBytesPerSecond;
  }
}

const PROGRESS_THROTTLE_MS = 100;
const RETRY_BACKOFF_MS = 400;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 单次下载会话：统一管理中止信号、三超时、进度节流与慢速探测。
 * 不变量：`signal.aborted` 后所有 worker 立即停手；`slowError` 非空表示因过慢放弃。
 */
class DownloadSession {
  readonly controller = new AbortController();
  slowError: DownloadTooSlowError | null = null;
  private total = 0;
  private received = 0;
  private firstByteAt: number | null = null;
  private lastEmitAt = 0;
  private slowTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly totalTimer: NodeJS.Timeout;
  private readonly tuning: DownloadTuning;
  private readonly abortIfSlow: boolean;
  private readonly onProgress?: (progress: DownloadProgress) => void;

  constructor(
    tuning: DownloadTuning,
    abortIfSlow: boolean,
    onProgress?: (progress: DownloadProgress) => void
  ) {
    this.tuning = tuning;
    this.abortIfSlow = abortIfSlow;
    this.onProgress = onProgress;
    this.totalTimer = setTimeout(
      () =>
        this.abort(
          new Error(`下载超时（超过 ${Math.max(1, Math.round(tuning.timeoutMs / 60_000))} 分钟）`)
        ),
      tuning.timeoutMs
    );
    this.armIdle();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  setTotal(total: number): void {
    if (total > 0) this.total = total;
  }

  abort(error: Error): void {
    if (!this.controller.signal.aborted) this.controller.abort(error);
  }

  /** 收到数据：累计进度、重置空闲计时、首字节时启动慢速探测、节流上报 */
  noteReceived(bytes: number): void {
    this.received += bytes;
    this.armIdle();
    const now = Date.now();
    if (this.firstByteAt === null) {
      this.firstByteAt = now;
      this.startSlowProbe();
    }
    if (!this.onProgress) return;
    if (now - this.lastEmitAt < PROGRESS_THROTTLE_MS) return;
    this.lastEmitAt = now;
    this.report();
  }

  /** 分块失败回滚已计入的字节数（重试不重复计数，进度不死涨） */
  rollback(bytes: number): void {
    this.received = Math.max(0, this.received - bytes);
  }

  dispose(): void {
    clearTimeout(this.totalTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.slowTimer) clearTimeout(this.slowTimer);
    this.idleTimer = null;
    this.slowTimer = null;
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () =>
        this.abort(
          new Error(
            `下载空闲超时（${Math.max(1, Math.round(this.tuning.idleTimeoutMs / 60_000))} 分钟无数据到达）`
          )
        ),
      this.tuning.idleTimeoutMs
    );
  }

  private startSlowProbe(): void {
    if (!this.abortIfSlow || this.slowTimer) return;
    this.slowTimer = setTimeout(() => {
      this.slowTimer = null;
      if (this.firstByteAt === null || this.controller.signal.aborted) return;
      const elapsed = Date.now() - this.firstByteAt;
      if (
        !isTooSlow(
          elapsed,
          this.received,
          this.tuning.slowWindowMs,
          this.tuning.slowMinBytesPerSecond
        )
      ) {
        return;
      }
      const bytesPerSecond = this.received / Math.max(1, elapsed / 1000);
      const error = new DownloadTooSlowError(bytesPerSecond, this.tuning.slowMinBytesPerSecond);
      this.slowError = error;
      this.abort(error);
    }, this.tuning.slowWindowMs);
  }

  private report(): void {
    if (!this.onProgress) return;
    const total = this.total;
    this.onProgress({
      received: this.received,
      total,
      percent: total > 0 ? Math.min(100, Math.floor((this.received / total) * 100)) : 0
    });
  }
}

/**
 * 发起请求并给「拿到响应头」加超时；响应体读取继续受会话整体信号约束。
 * 局部超时用独立 AbortController（AbortSignal.any 合并），拿到响应头后立刻清定时器。
 */
async function fetchWithHeaderTimeout(
  fetchFn: DownloadFetch,
  url: string,
  headers: Record<string, string>,
  session: DownloadSession,
  responseTimeoutMs: number
): Promise<Response> {
  const local = new AbortController();
  const timer = setTimeout(
    () =>
      local.abort(
        new Error(
          `下载响应超时（未在 ${Math.max(1, Math.round(responseTimeoutMs / 1000))} 秒内收到服务器响应）`
        )
      ),
    responseTimeoutMs
  );
  try {
    return await fetchFn(url, {
      headers,
      signal: AbortSignal.any([session.signal, local.signal])
    });
  } finally {
    clearTimeout(timer);
  }
}

/** 按指定文件偏移写入全部字节（处理部分写） */
async function writeAll(file: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await file.write(
      data,
      offset,
      data.length - offset,
      position + offset
    );
    if (bytesWritten <= 0) throw new Error('写入安装包失败（磁盘写入返回 0 字节）');
    offset += bytesWritten;
  }
}

interface RangeProbe {
  /** 服务器是否支持按区间取（206 + Content-Range） */
  supported: boolean;
  total: number | null;
}

/** 用 `Range: bytes=0-0` 探测：支持 Range → 拿到总大小；返回 200 → 站点忽略 Range（走单流） */
async function probeRangeSupport(
  url: string,
  fetchFn: DownloadFetch,
  session: DownloadSession,
  tuning: DownloadTuning
): Promise<RangeProbe> {
  const response = await fetchWithHeaderTimeout(
    fetchFn,
    url,
    { Range: 'bytes=0-0' },
    session,
    tuning.responseTimeoutMs
  );
  const contentRange = parseContentRange(response.headers.get('content-range'));
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 206) {
    return contentRange
      ? { supported: true, total: contentRange.total }
      : { supported: false, total: null };
  }
  if (response.ok) {
    // 站点忽略 Range（Gitee 备用通道即如此，直接 200 回整包）：最多下到 1 字节就取消，转单流
    return { supported: false, total: null };
  }
  throw new Error(`下载失败：HTTP ${response.status}`);
}

/**
 * Range 分块并发下载：动态队列取块（速度不均的连接不会拖住整体）、每块独立重试、
 * 进度按实际写入字节聚合。任一块彻底失败 → 立即中止全部在途请求并上抛原因。
 */
async function downloadByRanges(
  url: string,
  file: FileHandle,
  total: number,
  fetchFn: DownloadFetch,
  session: DownloadSession,
  tuning: DownloadTuning
): Promise<void> {
  const ranges = planByteRanges(total, tuning.chunkSize);
  session.setTotal(total);
  let cursor = 0;

  const downloadOne = async (range: ByteRange): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      let written = 0;
      try {
        const response = await fetchWithHeaderTimeout(
          fetchFn,
          url,
          { Range: `bytes=${range.start}-${range.end}` },
          session,
          tuning.responseTimeoutMs
        );
        if (response.status !== 206 || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`分块下载失败（Range 请求返回 HTTP ${response.status}）`);
        }
        const contentRange = parseContentRange(response.headers.get('content-range'));
        if (!contentRange || contentRange.start !== range.start || contentRange.end !== range.end) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('分块下载失败（服务器返回的字节区间与请求不一致）');
        }
        const reader = response.body.getReader();
        let position = range.start;
        while (true) {
          const { done, value } = await reader.read();
          if (value && position + value.length > range.end + 1) {
            await reader.cancel().catch(() => undefined);
            throw new Error('分块下载失败（响应超出请求的字节区间）');
          }
          if (done) break;
          await writeAll(file, value, position);
          position += value.length;
          written += value.length;
          session.noteReceived(value.length);
        }
        if (written !== range.end - range.start + 1) {
          throw new Error('分块下载不完整（连接提前结束）');
        }
        return;
      } catch (error) {
        session.rollback(written);
        // 整体超时 / 空闲超时 / 慢速放弃：不再重试，错误由上抛链路（或 slowError）给出
        if (session.signal.aborted || attempt >= tuning.retries) throw error;
        await delay(RETRY_BACKOFF_MS * (attempt + 1));
      }
    }
  };

  const worker = async (): Promise<void> => {
    while (!session.signal.aborted) {
      const index = cursor++;
      if (index >= ranges.length) return;
      try {
        await downloadOne(ranges[index]);
      } catch (error) {
        // 首个失败者叫停其余在途块：否则回退备用通道后旧连接还在抢带宽
        session.abort(error instanceof Error ? error : new Error(messageOf(error)));
        throw error;
      }
    }
  };

  const workerCount = Math.max(1, Math.min(tuning.concurrency, ranges.length));
  const results = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;
  // 被外部中止（超时/慢速）且各 worker 恰好正常退出时，仍要把中止原因抛给上层
  if (session.signal.aborted) {
    throw session.signal.reason instanceof Error ? session.signal.reason : new Error('下载已中止');
  }
}

/** 单流整包下载（站点不支持 Range，如 Gitee 备用通道） */
async function downloadSingleStream(
  url: string,
  file: FileHandle,
  fetchFn: DownloadFetch,
  session: DownloadSession,
  tuning: DownloadTuning
): Promise<void> {
  const response = await fetchWithHeaderTimeout(
    fetchFn,
    url,
    {},
    session,
    tuning.responseTimeoutMs
  );
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`下载失败：HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  const total =
    Number.isSafeInteger(declared) && declared > 0 && declared <= MAX_DOWNLOAD_TOTAL_BYTES
      ? declared
      : 0;
  session.setTotal(total);
  const reader = response.body.getReader();
  let position = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (position + value.length > MAX_DOWNLOAD_TOTAL_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('下载内容超过 1GB 上限，已拒绝');
    }
    await writeAll(file, value, position);
    position += value.length;
    session.noteReceived(value.length);
  }
  if (total > 0 && position !== total) {
    throw new Error(`下载不完整（已接收 ${position} / ${total} 字节），已删除，请重试`);
  }
}

/**
 * 流式计算文件 sha512（base64）。
 * 安装包 90MB 级：分块读，峰值只有一个 64KB 级读缓冲，不把整包读进内存。
 */
function hashFileSha512(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

/**
 * 下载安装包到 `targetPath`：探测 Range → 分块并发（支持时）或单流整包 → 大小校验 →
 * sha512 校验。任何失败都会删除半成品文件并抛错（错误信息可直接展示给用户）。
 */
export async function downloadInstallerFile(
  url: string,
  targetPath: string,
  options: DownloadInstallerOptions
): Promise<void> {
  const tuning: DownloadTuning = { ...DEFAULT_DOWNLOAD_TUNING, ...options.tuning };
  await mkdir(dirname(targetPath), { recursive: true });
  await rm(targetPath, { force: true });

  const session = new DownloadSession(tuning, options.abortIfSlow === true, options.onProgress);
  let file: FileHandle | null = null;
  try {
    const probe = await probeRangeSupport(url, options.fetchFn, session, tuning);
    file = await open(targetPath, 'w');
    if (probe.supported && probe.total !== null) {
      await downloadByRanges(url, file, probe.total, options.fetchFn, session, tuning);
      const size = (await file.stat()).size;
      if (size !== probe.total) {
        throw new Error(
          `下载不完整（文件 ${size} 字节 / 期望 ${probe.total} 字节），已删除，请重试`
        );
      }
    } else {
      await downloadSingleStream(url, file, options.fetchFn, session, tuning);
    }
    await file.close();
    file = null;

    const digest = await hashFileSha512(targetPath);
    if (digest !== options.expectedSha512) {
      throw new Error('下载内容完整性校验失败（sha512 不匹配），已删除，请重试');
    }
  } catch (error) {
    session.abort(error instanceof Error ? error : new Error(messageOf(error)));
    if (file) {
      await file.close().catch(() => undefined);
    }
    await rm(targetPath, { force: true }).catch(() => undefined);
    // 因慢速主动中止：统一抛出带速度信息的专用错误（上层写回退原因 / 最终提示）
    if (session.slowError) throw session.slowError;
    throw error;
  } finally {
    session.dispose();
  }
}
