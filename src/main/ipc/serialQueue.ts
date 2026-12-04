/**
 * 读-改-写串行队列。
 *
 * 用途：并发任务各自「读表 → 合并 → 写盘」会互相覆盖（last-writer-wins），
 * 存储层的单键写入顺序保证不了这个整体竞态，必须把三步骤串成一组执行。
 * 现状使用者：API Cookie jar、SSH known_hosts。
 */
export interface SerialQueue {
  /** 把任务排到队尾；返回该任务自身的结果（前一个任务失败不影响后续） */
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createSerialQueue(): SerialQueue {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const next = chain.then(task, task);
      chain = next.catch(() => undefined);
      return next;
    }
  };
}
