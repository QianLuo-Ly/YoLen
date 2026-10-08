/**
 * 指数退避重连策略（纯函数，无 electron / 网络 / 定时器依赖，可单测）。
 *
 * 抽出的动机：MQ（`mq/rabbit.ts`）与 SSH 各自手写了一遍「2s→4s→8s…封顶 30s + 连续失败 N 次停止」，
 * 各写一份必然漂移（AGENTS.md §5.6 复用优先）。本模块只回答两个问题——
 * 「第 N 次重试该等多久」与「还该不该重试」——不接触定时器与连接，
 * 因此任何长连接（SSH / WS / SSE / MQ / DB）都能复用同一套退避口径。
 */

/** 退避策略：描述退避曲线与放弃条件，不含任何运行时状态 */
export interface BackoffPolicy {
  /** 首次重试延迟（毫秒） */
  readonly baseMs: number;
  /** 退避倍率（每次失败乘以此值） */
  readonly factor: number;
  /** 单次延迟上限（毫秒）——长时间宕机后仍要保持可感知的重试节奏 */
  readonly capMs: number;
  /** 连续失败上限；达到即放弃并提供手动重连入口（防服务端长宕机时无限空转） */
  readonly maxAttempts: number;
}

/**
 * 默认策略：2s → 4s → 8s → 16s → 30s（封顶），连续 5 次失败放弃。
 * 口径与 AGENTS.md §5.4「重连退避」一致（原 MQ 实现即此参数）。
 */
export const DEFAULT_BACKOFF: BackoffPolicy = {
  baseMs: 2_000,
  factor: 2,
  capMs: 30_000,
  maxAttempts: 5
};

/** 把外部传入的策略收敛为可用值：倍率 <1 会让延迟递减（越试越快，等于没有退避），按 1 处理 */
function normalize(policy: BackoffPolicy): BackoffPolicy {
  const factor = Number.isFinite(policy.factor) && policy.factor > 1 ? policy.factor : 1;
  const baseMs = Number.isFinite(policy.baseMs) && policy.baseMs > 0 ? policy.baseMs : 1;
  const capMs = Number.isFinite(policy.capMs) && policy.capMs >= baseMs ? policy.capMs : baseMs;
  return { baseMs, factor, capMs, maxAttempts: policy.maxAttempts };
}

/**
 * 第 `attempt` 次重试（从 1 开始计数）应等待的毫秒数。
 * 非法 attempt（0 / 负数 / 小数 / NaN / Infinity）按第 1 次处理；
 * 返回值恒为有限正数——幂运算在大 attempt 下会溢出为 Infinity，
 * 直接把 Infinity 交给 setTimeout 会退化成 1ms 忙等，因此必须 clamp 回 cap。
 */
export function backoffDelay(policy: BackoffPolicy, attempt: number): number {
  const p = normalize(policy);
  const n = Number.isFinite(attempt) ? Math.max(1, Math.trunc(attempt)) : 1;
  const raw = p.baseMs * p.factor ** (n - 1);
  return Number.isFinite(raw) ? Math.min(raw, p.capMs) : p.capMs;
}

/** 第 `attempt` 次重试是否仍在允许范围内（超出上限即应放弃并提示用户手动重连） */
export function shouldRetry(policy: BackoffPolicy, attempt: number): boolean {
  const max = Number.isFinite(policy.maxAttempts) ? Math.max(1, Math.trunc(policy.maxAttempts)) : 1;
  const n = Number.isFinite(attempt) ? Math.trunc(attempt) : 0;
  return n >= 1 && n <= max;
}

/** 放弃前累计等待的毫秒数（用于「已重试 5 次、约 1 分钟」这类可操作提示文案） */
export function totalWaitMs(policy: BackoffPolicy): number {
  const p = normalize(policy);
  let total = 0;
  for (let attempt = 1; shouldRetry(policy, attempt); attempt += 1) {
    total += backoffDelay(p, attempt);
  }
  return total;
}
