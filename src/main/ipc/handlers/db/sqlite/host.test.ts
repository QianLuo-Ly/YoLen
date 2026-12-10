import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteHost, type SqliteWorkerEvent, type SqliteWorkerLike } from './host';
import type { SqliteWorkerInit, SqliteWorkerMessage } from './protocol';

/**
 * SqliteHost 状态机回归（纯逻辑，无真实线程）。
 *
 * 这里锁的是「改造后绝不能退化」的四件事：
 * 1. 请求串行（sql.js 单线程同步，并发发包会让执行顺序不可控）；
 * 2. 超时后连接整体失效，而不是让用户对着一块永远转圈的界面发呆；
 * 3. 初始化失败/线程崩溃必须把真实原因抛出来，不能变成静默挂起；
 * 4. 迟到应答要丢弃（超时已经结算过的请求，绝不能二次 resolve）。
 */

const INIT: SqliteWorkerInit = { driverDir: '/drivers/node_modules', filePath: '/tmp/test.db' };

class FakeWorker implements SqliteWorkerLike {
  readonly sent: Array<Record<string, unknown>> = [];
  terminated = false;
  private readonly listeners = new Map<SqliteWorkerEvent, Array<(arg: unknown) => void>>();

  postMessage = (message: unknown): void => {
    this.sent.push(message as Record<string, unknown>);
  };

  subscribe = (event: SqliteWorkerEvent, listener: (arg: unknown) => void): void => {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  };

  terminate = (): Promise<number> => {
    this.terminated = true;
    return Promise.resolve(0);
  };

  /** 模拟 worker 发消息回主线程 */
  emit = (message: SqliteWorkerMessage): void => {
    for (const listener of this.listeners.get('message') ?? []) listener(message);
  };

  emitError = (error: Error): void => {
    for (const listener of this.listeners.get('error') ?? []) listener(error);
  };

  emitExit = (code: number): void => {
    for (const listener of this.listeners.get('exit') ?? []) listener(code);
  };

  /** 最近一条请求 */
  get last(): Record<string, unknown> {
    return this.sent[this.sent.length - 1];
  }
}

/** 起一个已握手的 host（factory 固定返回同一个 fake） */
async function openHost(): Promise<{ host: SqliteHost; worker: FakeWorker }> {
  const worker = new FakeWorker();
  const opening = SqliteHost.open(INIT, () => worker, 5_000);
  worker.emit({ kind: 'ready' });
  const host = await opening;
  return { host, worker };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SqliteHost 初始化', () => {
  it('ready 后可用，请求带自增 id 与类型', async () => {
    const { host, worker } = await openHost();
    expect(host.failed).toBe(false);

    const pending = host.query('SELECT 1', []);
    expect(worker.last).toMatchObject({ id: 1, type: 'query', sql: 'SELECT 1', params: [] });
    worker.emit({
      kind: 'reply',
      id: 1,
      ok: true,
      result: { fields: ['a'], rows: [{ a: 1 }], rowCount: 1, hasMore: false }
    });
    await expect(pending).resolves.toEqual({
      fields: ['a'],
      rows: [{ a: 1 }],
      rowCount: 1,
      hasMore: false
    });
  });

  it('init-error 抛出驱动给出的真实原因，而不是含糊的超时', async () => {
    const worker = new FakeWorker();
    const opening = SqliteHost.open(INIT, () => worker, 5_000);
    worker.emit({ kind: 'init-error', error: '驱动未安装（sql.js），请先下载驱动' });
    await expect(opening).rejects.toThrow('驱动未安装（sql.js），请先下载驱动');
    expect(worker.terminated).toBe(true);
  });

  it('初始化期间线程崩溃：立刻失败，不等满 init 超时', async () => {
    const worker = new FakeWorker();
    const opening = SqliteHost.open(INIT, () => worker, 60_000);
    worker.emitExit(1);
    await expect(opening).rejects.toThrow('SQLite 工作线程已退出');
  });

  it('初始化超时：终止线程并报超时', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const opening = SqliteHost.open(INIT, () => worker, 1_000);
    const assertion = expect(opening).rejects.toThrow('初始化超时');
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(worker.terminated).toBe(true);
  });
});

describe('SqliteHost 请求串行', () => {
  it('前一个请求结算前不发下一条', async () => {
    const { host, worker } = await openHost();
    const first = host.query('SELECT 1', []);
    const second = host.exec('INSERT INTO t VALUES (1)', []);
    expect(worker.sent).toHaveLength(1); // 第二条还在队列里

    worker.emit({
      kind: 'reply',
      id: 1,
      ok: true,
      result: { fields: [], rows: [], rowCount: 1, hasMore: false }
    });
    await first;
    expect(worker.sent).toHaveLength(2);
    expect(worker.last).toMatchObject({ type: 'exec' });

    worker.emit({ kind: 'reply', id: 2, ok: true, result: { rowCount: 1 } });
    await expect(second).resolves.toEqual({ rowCount: 1 });
  });

  it('前一个请求失败不阻断后续请求', async () => {
    const { host, worker } = await openHost();
    const first = host.query('SELEC 1', []);
    worker.emit({ kind: 'reply', id: 1, ok: false, error: 'near "SELEC": syntax error' });
    await expect(first).rejects.toThrow('syntax error');

    const second = host.query('SELECT 1', []);
    expect(worker.last).toMatchObject({ type: 'query' });
    worker.emit({
      kind: 'reply',
      id: 2,
      ok: true,
      result: { fields: [], rows: [], rowCount: 0, hasMore: false }
    });
    await expect(second).resolves.toMatchObject({ rowCount: 0 });
  });

  it('失败请求的错误原样带回（供 friendlyDbError 脱敏展示）', async () => {
    const { host, worker } = await openHost();
    const pending = host.exec('INSERT INTO no_such_table VALUES (1)', []);
    worker.emit({ kind: 'reply', id: 1, ok: false, error: 'no such table: no_such_table' });
    await expect(pending).rejects.toThrow('no such table: no_such_table');
  });
});

describe('SqliteHost 超时与中断', () => {
  it('查询超时：请求失败 + 连接失效 + 线程终止 + 后续请求立刻拒绝', async () => {
    vi.useFakeTimers();
    const { host, worker } = await openHost();
    const pending = host.query(
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT * FROM c',
      [],
      1_000
    );
    const assertion = expect(pending).rejects.toThrow('请求超时');
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;

    expect(host.failed).toBe(true);
    expect(worker.terminated).toBe(true);
    await expect(host.query('SELECT 1', [])).rejects.toThrow('因超时中断');
  });

  it('超时后迟到的应答被丢弃，不会二次结算', async () => {
    vi.useFakeTimers();
    const { host, worker } = await openHost();
    const pending = host.query('SELECT 1', [], 1_000);
    const assertion = expect(pending).rejects.toThrow('请求超时');
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    // 此时 host 已失效，迟到应答不应抛异常也不应改变任何状态
    expect(() =>
      worker.emit({
        kind: 'reply',
        id: 1,
        ok: true,
        result: { fields: [], rows: [], rowCount: 0, hasMore: false }
      })
    ).not.toThrow();
  });

  it('取消（abort）让在途请求失败且连接失效', async () => {
    const { host, worker } = await openHost();
    const pending = host.query('SELECT 1', []);
    host.abort('查询已取消');
    await expect(pending).rejects.toThrow('查询已取消');
    expect(host.failed).toBe(true);
    expect(worker.terminated).toBe(true);
  });

  it('abort 之后的新请求提示「连接已失效」，不能沿用「已取消」', async () => {
    const { host } = await openHost();
    const pending = host.query('SELECT 1', []);
    host.abort('查询已取消');
    await expect(pending).rejects.toThrow('查询已取消');
    // 新请求压根没执行过，报「已取消」会让用户误以为它被取消了
    await expect(host.query('SELECT 1', [])).rejects.toThrow('连接已失效，请重新连接');
  });

  it('线程 error 事件：在途请求全部失败', async () => {
    const { host, worker } = await openHost();
    const pending = host.query('SELECT 1', []);
    worker.emitError(new Error('out of memory'));
    await expect(pending).rejects.toThrow('out of memory');
    expect(host.failed).toBe(true);
  });
});

describe('SqliteHost 关闭', () => {
  it('先发 close 请求（触发落盘）再终止线程', async () => {
    const { host, worker } = await openHost();
    const closing = host.close();
    expect(worker.last).toMatchObject({ type: 'close' });
    worker.emit({ kind: 'reply', id: 1, ok: true });
    await closing;
    expect(worker.terminated).toBe(true);
  });

  it('close 请求失败仍然终止线程，并把错误抛给调用方', async () => {
    const { host, worker } = await openHost();
    const closing = host.close();
    worker.emit({ kind: 'reply', id: 1, ok: false, error: 'disk full' });
    await expect(closing).rejects.toThrow('disk full');
    expect(worker.terminated).toBe(true);
  });

  it('已失效的连接再 close 不再发请求，只终止线程', async () => {
    const { host, worker } = await openHost();
    host.abort('查询已取消');
    await host.close();
    expect(worker.terminated).toBe(true);
    expect(worker.sent).toHaveLength(0);
  });
});
