/**
 * 通用自动重连调度器（不依赖 electron / 不依赖任何具体连接类型；定时器可注入 → 可单测）。
 *
 * 承担所有长连接重连都必须处理的同一组问题（AGENTS.md §5.4）：
 * 1. 指数退避与连续失败上限（曲线本身由 `backoff.ts` 的 BackoffPolicy 描述，本模块只负责「何时算第几次」）；
 * 2. **竞态守卫**——握手是异步的，期间用户可能已主动断开、或已建立新连接；此时刚落地的连接
 *    必须被丢弃（`discard`）而不是无条件下发「重连成功」，否则会留下孤儿 socket、顶掉用户的新连接；
 * 3. 状态可观察——每次调度 / 成功 / 放弃都通过回调暴露，由调用方翻译成用户看得懂的事件。
 *
 * 与 BackoffPolicy 的分工：`backoffDelay()` 算「这次等多久」，本模块管「这次该不该发、发完怎么收尾」。
 * 把这段逻辑从各模块内联的 setTimeout 里抽出来，是为了让「竞态守卫」这条最容易写错、
 * 又最难在真实网络里复现的分支能被假定时器精确测到。
 */

import { DEFAULT_BACKOFF, backoffDelay, shouldRetry, type BackoffPolicy } from './backoff';

/** 重连过程对外暴露的观察点（均由调用方翻译成事件/日志，本模块不产生任何用户文案） */
export interface ReconnectEvents<T> {
  /** 将在 delayMs 毫秒后发起第 attempt 次尝试（从 1 开始）——调用方据此提示「第 N 次重连，X 秒后重试」 */
  scheduled: (attempt: number, delayMs: number) => void;
  /** 重连成功，且握手结果已交给调用方（此时控制器已自行停止，无需再调 cancel） */
  succeeded: (handle: T) => void;
  /** 达到上限放弃（此后不再有任何回调，需由调用方提供手动重连入口） */
  gaveUp: () => void;
  /** 单次握手失败、将继续退避（可选，用于诊断日志；用户可见文案一般只在 gaveUp 时给） */
  failed?: (attempt: number, error: unknown) => void;
}

export interface ReconnectOptions<T> {
  /** 发起一次握手；抛错/拒绝即视为本次失败 */
  connect: () => Promise<T>;
  /**
   * 竞态守卫：返回 true 表示「已经有可用连接了」，本次重连应放弃。
   * 这是防「重连把用户手动新建的连接顶掉」的关键钩子，调用方用「连接表里是否已有该 id」实现即可。
   */
  hasLiveConnection: () => boolean;
  /** 因竞态/取消而丢弃刚落地的连接（释放 socket / keepalive，避免孤儿资源） */
  discard: (handle: T) => void;
  events: ReconnectEvents<T>;
  /** 退避策略，默认 DEFAULT_BACKOFF（2s→4s→8s→16s→30s 封顶，5 次放弃） */
  policy?: BackoffPolicy;
  /** 定时器注入（单测传假定时器）；默认使用全局 setTimeout / clearTimeout */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * 重连控制器：句柄类型不出现在对外接口上（只需在 `succeeded`/`discard` 内部流转），
 * 因此不携带泛型参数——调用方也不必为「控制器是什么类型」写一遍类型体操。
 */
export interface ReconnectController {
  /** 开始重连（从第 1 次尝试起）；重复调用为幂等空操作 */
  start: () => void;
  /** 取消重连：等待中的定时器被清除，进行中的握手结果落地后会被丢弃 */
  cancel: () => void;
  /** 是否仍在重连流程中（等待或握手中） */
  isPending: () => boolean;
  /** 已发起的尝试次数（诊断/测试用） */
  attempts: () => number;
}

/**
 * 创建一条连接的重连控制器（一次「断线→恢复」对应一个控制器实例）。
 * 生命周期：`start()` → 若干次 `scheduled` → 恰好一次（`succeeded` | `gaveUp`）或 `cancel()`。
 */
export function createReconnector<T>(options: ReconnectOptions<T>): ReconnectController {
  const policy = options.policy ?? DEFAULT_BACKOFF;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  // 初始即为「未运行」：未 start() 前的 cancel() 必须是空操作
  let stopped = true;

  const stop = (): void => {
    stopped = true;
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const scheduleNext = (): void => {
    const attempt = attempts + 1;
    if (!shouldRetry(policy, attempt)) {
      stop();
      options.events.gaveUp();
      return;
    }
    attempts = attempt;
    const delayMs = backoffDelay(policy, attempt);
    options.events.scheduled(attempt, delayMs);
    timer = setTimer(() => {
      timer = undefined;
      void attemptConnect();
    }, delayMs);
  };

  const attemptConnect = async (): Promise<void> => {
    if (stopped) return;
    // 等待期间用户已手动重连成功：本次作废，不打扰新的可用连接
    if (options.hasLiveConnection()) {
      stop();
      return;
    }

    let handle: T;
    try {
      handle = await options.connect();
    } catch (error) {
      if (stopped) return; // 失败落地前已被取消：不再续排下一次
      options.events.failed?.(attempts, error);
      scheduleNext();
      return;
    }

    // 握手期间被取消 / 期间已有新连接建立 → 丢弃刚落地的连接。
    // 这一步是防孤儿资源的核心：晚到的成功同样是有害的副作用。
    if (stopped || options.hasLiveConnection()) {
      options.discard(handle);
      if (!stopped) stop();
      return;
    }

    stop();
    options.events.succeeded(handle);
  };

  return {
    start: (): void => {
      if (!stopped) return;
      stopped = false;
      attempts = 0;
      scheduleNext();
    },
    cancel: (): void => {
      stop();
      // 取消后不再接受任何续排：attempts 归零以便复用同一控制器对象时语义一致
      attempts = 0;
    },
    isPending: (): boolean => !stopped,
    attempts: (): number => attempts
  };
}
