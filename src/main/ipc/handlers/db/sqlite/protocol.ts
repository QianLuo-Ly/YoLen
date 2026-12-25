/**
 * SQLite worker 线程协议（主线程 ↔ worker）。
 *
 * 为什么要有 worker：sql.js 是**同步 WASM**，一条 `SELECT` 全表扫描或无限递归 CTE 会
 * 一直占着执行线程，期间事件循环完全停摆——放在主进程里就是整个应用卡死（连「取消」
 * 按钮的 IPC 都收不到）。放进 worker 后主线程永远可响应，且 terminate 成为真正可行的中断手段
 * （同步 WASM 没有其它打断方式）。
 *
 * 协议刻意保持扁平（纯可结构化克隆的数据），不传函数、不传类实例：
 * worker 与主线程是两个 isolate，共享的只有消息。
 */

/** worker 启动参数（workerData） */
export interface SqliteWorkerInit {
  /**
   * 驱动所在 node_modules 的绝对路径（userData/drivers/node_modules）。
   * 必须在主线程算好传进来：worker 里 `require('electron')` 拿到的是可执行文件路径字符串，
   * 调 `app.getPath()` 会直接抛错。
   */
  driverDir: string;
  /** 数据库文件绝对路径（已由主线程校验/规范化；文件不存在则建空库） */
  filePath: string;
}

/** worker 可执行的请求类型 */
export type SqliteWorkerRequest =
  /** 读路径：prepare + step，行数上限与 sanitize 在 worker 内完成，跨线程只传截断后的结果 */
  | { id: number; type: 'query'; sql: string; params: unknown[] }
  /** 写路径：run（不落盘，调用方随后单独发 persist） */
  | { id: number; type: 'exec'; sql: string; params: unknown[] }
  /** 事务控制：BEGIN / COMMIT / ROLLBACK；事务内不调用 export，避免关闭活动事务 */
  | { id: number; type: 'transaction'; op: 'begin' | 'commit' | 'rollback' }
  /** 内存库导出并原子写回文件（不得在活动事务内调用） */
  | { id: number; type: 'persist' }
  /** 列出表/视图名 */
  | { id: number; type: 'listTables' }
  /** 落盘并关闭数据库 */
  | { id: number; type: 'close' };

/** 读路径结果（已 sanitize，可直接过 IPC） */
export interface SqliteQueryResult {
  fields: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  /** 达到行数上限且仍有剩余行（渲染层据此提示「结果已截断」） */
  hasMore: boolean;
}

/** 写路径结果 */
export interface SqliteExecResult {
  /** INSERT/UPDATE/DELETE 影响的行数（sql.js 的 run 不返回，须用 getRowsModified） */
  rowCount: number;
}

/** 导入事务句柄（与 DbImportTx 同形；协议层不依赖主进程 util） */
export interface SqliteTransaction {
  query: (sql: string, params?: unknown[]) => Promise<void>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

/** worker → 主线程消息 */
export type SqliteWorkerMessage =
  /** 初始化完成（驱动加载 + 库打开），此后才接受请求 */
  | { kind: 'ready' }
  /** 初始化失败：主线程据此让建连直接失败并带上真实原因 */
  | { kind: 'init-error'; error: string }
  /** 请求应答（id 与请求一一对应） */
  | { kind: 'reply'; id: number; ok: true; result?: unknown }
  | { kind: 'reply'; id: number; ok: false; error: string };

/**
 * 请求超时预算。
 *
 * 读请求用与关系型驱动一致的 QUERY_TIMEOUT_MS 语义（30s）：sql.js 全内存运行，
 * 正常查询远快于此，真超了基本都是病态语句（笛卡尔积 / 无限递归），此时 terminate 是唯一出路。
 *
 * 落盘单独给更长的预算：`db.export()` + 写盘是**同步内存拷贝 + 磁盘 IO**，
 * 几百 MB 的库文件在慢盘上很容易超过 30s，用查询超时去杀它会误杀正常操作
 * （而且杀掉一个刚写完一半的 export 毫无意义——原子写保证原文件未损，但用户的修改就丢了）。
 */
export const SQLITE_QUERY_TIMEOUT_MS = 30_000;
export const SQLITE_IO_TIMEOUT_MS = 120_000;
/** 初始化（驱动加载 + 读文件进内存）预算：大库冷启动慢，给足时间 */
export const SQLITE_INIT_TIMEOUT_MS = 120_000;
