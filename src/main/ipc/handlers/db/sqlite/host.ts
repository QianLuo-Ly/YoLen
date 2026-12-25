import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  SQLITE_INIT_TIMEOUT_MS,
  SQLITE_IO_TIMEOUT_MS,
  SQLITE_QUERY_TIMEOUT_MS,
  type SqliteExecResult,
  type SqliteQueryResult,
  type SqliteTransaction,
  type SqliteWorkerInit,
  type SqliteWorkerMessage
} from './protocol';

/**
 * 主线程侧的 worker 句柄封装：spawn / 串行请求 / 超时 / 终止。
 *
 * 设计要点：
 * - **串行**：sql.js 本身就是单线程同步执行，并发发请求只会让 worker 内部的执行顺序
 *   不可控，这里统一排队，语义与改造前的同步执行完全一致。
 * - **超时 = 终止**：同步 WASM 没有「打断」这回事（`sqlite3_interrupt` 在单线程里永远等不到
 *   执行机会），唯一能把它从死循环里拽出来的手段是 terminate。所以超时后连接直接标记失效，
 *   后续请求立刻返回「请重新连接」——绝不假装还活着。
 * - **可注入工厂**：worker 本身没必要在 vitest 里真起线程，状态机逻辑靠注入假 worker
 *   全覆盖（见 host.test.ts）。
 */

/** worker 事件名（只关心这三类） */
export type SqliteWorkerEvent = 'message' | 'error' | 'exit';

/** worker 的最小接口面（Node Worker 的适配器只暴露这些，便于测试替身） */
export interface SqliteWorkerLike {
  postMessage: (message: unknown) => void;
  /** 事件订阅；listener 参数统一为 unknown，由订阅方自行收窄 */
  subscribe: (event: SqliteWorkerEvent, listener: (arg: unknown) => void) => void;
  terminate: () => Promise<unknown> | unknown;
}

/** 创建 worker 的工厂（测试注入替身用） */
export type SqliteWorkerFactory = (init: SqliteWorkerInit) => SqliteWorkerLike;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReadyWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 解析 worker 脚本路径。
 *
 * 打包后的坑：脚本在 asar 归档里，而 **Node 的 Worker 不走 Electron 给 fs 打的 asar 补丁**
 * （worker 侧用自己的方式打开脚本文件，看到的 `app.asar/...` 不是真实文件）。
 * 因此 electron-builder.yml 用 asarUnpack 把 worker 及其 chunk 解到 `app.asar.unpacked/`，
 * 这里只要发现解包版存在就换过去——不需要判断 app.isPackaged，也就不必让本模块依赖 electron
 * （依赖了就没法在 vitest 里直接测状态机）。
 */
function resolveWorkerScript(): string {
  const packed = join(__dirname, 'sqlite-worker.js');
  // 只在路径里真的出现 `/app.asar/` 这一层时才替换（开发态 out/main 路径不会命中）
  const unpacked = packed.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return unpacked !== packed && existsSync(unpacked) ? unpacked : packed;
}

/**
 * 默认工厂：起真实 worker 线程，脚本路径与主进程入口同目录
 * （打包后为 out/main/sqlite-worker.js，见 electron.vite.config.mts 的第二个 rollup 入口）。
 */
function spawnWorker(init: SqliteWorkerInit): SqliteWorkerLike {
  const worker = new Worker(resolveWorkerScript(), { workerData: init });
  // unref：worker 不应阻止进程退出。连接本身的回收走 lifecycle 的 close 钩子，
  // 不依赖 worker 线程自己退出（窗口全关后主进程该走就走）。
  worker.unref();
  return {
    postMessage: (message) => worker.postMessage(message),
    subscribe: (event, listener) => {
      // Node 的事件重载签名无法直接透传联合类型，按事件名分派
      if (event === 'message') worker.on('message', listener);
      else if (event === 'error') worker.on('error', listener as (error: Error) => void);
      else worker.on('exit', listener as (code: number) => void);
    },
    terminate: () => worker.terminate()
  };
}

export class SqliteHost {
  private readonly worker: SqliteWorkerLike;
  private readonly pending = new Map<number, Pending>();
  /** 失效原因（null = 可用）；一旦置值，所有新请求直接失败 */
  private dead: string | null = null;
  /** 初始化握手等待者（ready / init-error 到达时结算） */
  private readyWaiter: ReadyWaiter | null = null;
  private seq = 0;
  /** 串行队列：busy 时新请求排队，结算后自动放行下一条 */
  private readonly queue: Array<() => void> = [];
  private busy = false;
  /** 导入事务进行中：此期间禁止外部 persist（db.export 会关闭并回滚活动事务） */
  private inTransaction = false;

  private constructor(worker: SqliteWorkerLike) {
    this.worker = worker;
    worker.subscribe('message', (message) => this.handleMessage(message as SqliteWorkerMessage));
    worker.subscribe('error', (error) =>
      this.fail(`SQLite 工作线程异常：${(error as Error).message}`)
    );
    // 非主动 terminate 的退出（崩溃 / OOM）同样要结算所有等待中的请求
    worker.subscribe('exit', () => this.fail('SQLite 工作线程已退出'));
  }

  /**
   * 起 worker 并等待初始化完成（驱动加载 + 库文件读进内存）。
   * 初始化失败直接抛出真实原因——比「连接超时」这种含糊报错有用得多。
   */
  static async open(
    init: SqliteWorkerInit,
    factory: SqliteWorkerFactory = spawnWorker,
    timeoutMs: number = SQLITE_INIT_TIMEOUT_MS
  ): Promise<SqliteHost> {
    const host = new SqliteHost(factory(init));
    await host.waitReady(timeoutMs);
    return host;
  }

  /** 该 host 是否已失效（超时 / 取消 / 线程崩溃后为 true） */
  get failed(): boolean {
    return this.dead !== null;
  }

  /** 读路径 */
  query(
    sql: string,
    params: unknown[],
    timeoutMs = SQLITE_QUERY_TIMEOUT_MS
  ): Promise<SqliteQueryResult> {
    return this.enqueue<SqliteQueryResult>({ type: 'query', sql, params }, timeoutMs);
  }

  /** 写路径（不落盘，随后单独调用 persist） */
  exec(
    sql: string,
    params: unknown[],
    timeoutMs = SQLITE_QUERY_TIMEOUT_MS
  ): Promise<SqliteExecResult> {
    return this.enqueue<SqliteExecResult>({ type: 'exec', sql, params }, timeoutMs);
  }

  /**
   * 开启导入事务：事务内写操作不落盘，仅 COMMIT 成功后落盘一次。
   * 回滚失败不覆盖主错误（调用方只需知道导入失败，无需感知回滚本身的次生异常）。
   */
  async transaction(): Promise<SqliteTransaction> {
    await this.enqueue<void>({ type: 'transaction', op: 'begin' }, SQLITE_QUERY_TIMEOUT_MS);
    this.inTransaction = true;
    let committed = false;
    return {
      query: async (sql, params) => {
        await this.exec(sql, params ?? []);
      },
      commit: async () => {
        try {
          await this.enqueue<void>({ type: 'transaction', op: 'commit' }, SQLITE_QUERY_TIMEOUT_MS);
          committed = true;
          this.inTransaction = false;
          await this.persist();
        } catch (error) {
          this.inTransaction = false;
          if (!committed) {
            await this.enqueue<void>(
              { type: 'transaction', op: 'rollback' },
              SQLITE_QUERY_TIMEOUT_MS
            ).catch(() => undefined);
          }
          throw error;
        }
      },
      rollback: async () => {
        if (committed) return;
        this.inTransaction = false;
        await this.enqueue<void>(
          { type: 'transaction', op: 'rollback' },
          SQLITE_QUERY_TIMEOUT_MS
        ).catch(() => undefined);
      }
    };
  }

  /** 落盘（导出 + 原子写；超时预算独立，见 protocol.ts 的超时说明） */
  persist(): Promise<void> {
    if (this.inTransaction) {
      return Promise.reject(new Error('SQLite 导入事务进行中，不能单独落盘'));
    }
    return this.enqueue<void>({ type: 'persist' }, SQLITE_IO_TIMEOUT_MS);
  }

  /** 列出表 / 视图名 */
  listTables(): Promise<string[]> {
    return this.enqueue<string[]>({ type: 'listTables' }, SQLITE_QUERY_TIMEOUT_MS);
  }

  /**
   * 正常关闭：让 worker 落盘并释放数据库，然后终止线程。
   *
   * 失败兜底：即使落盘 / 关闭报错也必须 terminate（线程不终止就是一个僵尸句柄，
   * 用户以为断开连接了、后台还占着一份完整的内存库）；错误照常抛给调用方留痕。
   */
  async close(): Promise<void> {
    let failure: Error | null = null;
    if (!this.dead) {
      try {
        await this.enqueue<void>({ type: 'close' }, SQLITE_IO_TIMEOUT_MS);
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    await this.terminate();
    if (failure) throw failure;
  }

  /**
   * 强制中断（取消查询 / 超时用）：终止线程并让所有等待中的请求失败。
   *
   * 为什么不落盘：能走到这一步说明当前语句正在死循环里，此时内存库状态不可信；
   * 且此前每次写操作都已即时落盘，磁盘上是最新的已提交状态，terminate 不丢已提交数据。
   *
   * 在途请求拿到的是 `reason`（如「查询已取消」，ops.ts 据此展示为用户取消）；
   * 此后到达的新请求拿到的是「连接已失效」——不能让它们也显示成「已取消」，
   * 否则用户会以为刚发出的那条查询被取消了，而实际上它压根没执行。
   */
  abort(reason: string): void {
    this.fail(reason, `${reason}，连接已失效，请重新连接`);
  }

  /** 立即终止线程（不再发任何请求） */
  async terminate(): Promise<void> {
    this.fail('SQLite 连接已关闭');
    try {
      await this.worker.terminate();
    } catch {
      // terminate 本身失败（线程已退出）不影响结果
    }
  }

  // ---------- 内部实现 ----------

  /**
   * 排队执行（前一次失败不阻断后续：每次请求独立结算）。
   *
   * 空队列时**同步**送出：不绕一层微任务，调用方 `host.query()` 返回时请求已经
   * `postMessage` 出去了，与改造前的同步执行时序一致（也让调用点更好推断）。
   */
  private enqueue<T>(payload: RequestPayload, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = (): void => {
        this.busy = true;
        this.send<T>(payload, timeoutMs).then(
          (value) => {
            this.busy = false;
            this.drain();
            resolve(value);
          },
          (error: unknown) => {
            this.busy = false;
            this.drain();
            reject(error);
          }
        );
      };
      if (this.busy) this.queue.push(run);
      else run();
    });
  }

  /** 放行队列中的下一条 */
  private drain(): void {
    const next = this.queue.shift();
    if (next) next();
  }

  private send<T>(payload: RequestPayload, timeoutMs: number): Promise<T> {
    if (this.dead) return Promise.reject(new Error(this.dead));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        // 先摘除本条目（避免 fail 里重复 reject），再整体失效
        if (!this.pending.delete(id)) return;
        reject(new Error(`SQLite 请求超时（${timeoutMs}ms 未返回）`));
        this.fail('SQLite 连接已因超时中断，请重新连接');
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.worker.postMessage({ id, ...payload });
      } catch (error) {
        // worker 已退出（postMessage 抛 ERR_WORKER_NOT_RUNNING）：结算并失效
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
        this.fail('SQLite 工作线程已不可用，请重新连接');
      }
    });
  }

  private handleMessage(message: SqliteWorkerMessage): void {
    if (message.kind === 'ready') {
      this.settleReady(null);
      return;
    }
    if (message.kind === 'init-error') {
      this.settleReady(new Error(message.error));
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return; // 已被超时结算：丢弃迟到应答
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(message.error));
  }

  /** 结算初始化握手（幂等：迟到的握手消息直接忽略） */
  private settleReady(error: Error | null): void {
    const waiter = this.readyWaiter;
    if (!waiter) return;
    this.readyWaiter = null;
    clearTimeout(waiter.timer);
    if (error) {
      this.fail(error.message);
      waiter.reject(error);
    } else {
      waiter.resolve();
    }
  }

  /**
   * 整体失效：结算所有等待中的请求并终止线程（幂等）。
   * @param reason 在途请求收到的错误
   * @param deadReason 此后新请求收到的错误（默认同 reason）
   */
  private fail(reason: string, deadReason: string = reason): void {
    if (this.dead) return;
    this.dead = deadReason;
    this.inTransaction = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    // 初始化阶段就失效：握手等待者必须一起结算，否则要白等到 init 超时
    const waiter = this.readyWaiter;
    if (waiter) {
      this.readyWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    // 排队中还没发出的请求：立即放行，它们会在 send 里看到 dead 并直接拒绝，
    // 而不是一直挂在队列里等一条永远不会结算的在途请求
    for (const run of this.queue.splice(0)) run();
    void Promise.resolve(this.worker.terminate()).catch(() => {});
  }

  /** 等待 worker 初始化完成（ready / init-error / 线程崩溃 / 超时四条路径都会结算） */
  private waitReady(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiter = null;
        const error = new Error(`SQLite 工作线程初始化超时（${timeoutMs}ms）`);
        this.fail(error.message);
        reject(error);
      }, timeoutMs);
      this.readyWaiter = { resolve, reject, timer };
    });
  }
}

/** 请求载荷（id 由 send 补齐） */
type RequestPayload =
  | { type: 'query'; sql: string; params: unknown[] }
  | { type: 'exec'; sql: string; params: unknown[] }
  | { type: 'transaction'; op: 'begin' | 'commit' | 'rollback' }
  | { type: 'persist' }
  | { type: 'listTables' }
  | { type: 'close' };
