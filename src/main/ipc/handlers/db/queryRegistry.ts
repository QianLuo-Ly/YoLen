/**
 * 运行中查询注册表（纯逻辑，不依赖 electron / 驱动，可单测）。
 *
 * 用途：`DB_QUERY` 派发前登记、结算后注销；`DB_CANCEL_QUERY` 据此定位当前查询并下发中断。
 *
 * 为什么是队列而不是单槽位：同一连接上可能同时存在多次查询（驱动内部各自排队或并发），
 * 队首就是服务端此刻真正在执行的那条。取消只作用于队首，既符合驱动的中断语义
 * （中断的是服务端当前语句），也保证「已取消」标记落在真正被中断的那次查询上，
 * 而不是排在后面的某一次。
 */

/** 运行中的查询条目 */
export interface RunningQuery {
  /** 中断回调（驱动未实现中断则为 undefined，取消时返回明确提示） */
  cancel?: () => void | Promise<void>;
  /** 已受理取消请求：查询返回时据此判定「已取消」而不是「执行失败」 */
  cancelled: boolean;
  /**
   * 发起方标识（渲染层提供，如 `console:<id>` / `table:<connId>:<db>:<table>`）。
   * 同一连接上可能同时跑着不同视图的查询，取消必须按发起方精确定位，
   * 否则只能退化为「取消队首」，会误伤别人的查询。
   */
  owner?: string;
}

/** 连接 id → 待结算查询队列（队首为正在执行的那条） */
export const runningQueries = new Map<string, RunningQuery[]>();

/** 登记一次查询，返回条目引用（注销时按引用比对，队列允许并发登记） */
export function registerRunningQuery(
  id: string,
  cancel?: () => void | Promise<void>,
  owner?: string
): RunningQuery {
  const entry: RunningQuery = { cancel, cancelled: false, owner };
  const list = runningQueries.get(id);
  if (list) list.push(entry);
  else runningQueries.set(id, [entry]);
  return entry;
}

/** 注销一条查询：按引用精确摘除（重复注销幂等）；队列清空时删除该连接条目 */
export function unregisterRunningQuery(id: string, entry: RunningQuery): void {
  const list = runningQueries.get(id);
  if (!list) return;
  const index = list.indexOf(entry);
  if (index === -1) return;
  list.splice(index, 1);
  if (list.length === 0) runningQueries.delete(id);
}

/** 该连接正在执行的查询（队首）；无查询时为 undefined */
export function activeRunningQuery(id: string): RunningQuery | undefined {
  return runningQueries.get(id)?.[0];
}

/**
 * 定位要被取消的查询。
 * - 带 owner：精确匹配该发起方的查询；找不到返回 undefined（说明它已经结束了）
 * - 不带 owner：回退队首（服务端此刻正在执行的那条）
 */
export function findRunningQuery(id: string, owner?: string): RunningQuery | undefined {
  const list = runningQueries.get(id);
  if (!list || list.length === 0) return undefined;
  if (owner === undefined) return activeRunningQuery(id);
  // 同一发起方重复登记时取最新一条（旧的那次正在结算，取消应对准用户当下看到的这次）
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.owner === owner) return list[i];
  }
  return undefined;
}
