import { existsSync, statSync } from 'fs';
import { dirname, isAbsolute, resolve } from 'path';
import type { DbConnectionConfig } from '@shared/types';
import { messageOf } from '@shared/utils';
import { connections, disconnect, type ActiveConnection } from './util';
import { SqliteHost } from './sqlite/host';
import { isReadStatement } from './sqlite/classify';
import { driversNodeModulesDir } from '../../../drivers/install';

/**
 * 职责：SQLite 驱动（sql.js 纯 JS/WASM 实现），**全部数据库操作在 worker 线程执行**。
 *
 * 为什么必须搬进 worker：sql.js 是同步 WASM，一条全表扫描或无限递归 CTE 会把执行线程
 * 一直占住，期间事件循环完全停摆。放在主进程里等于整个应用卡死——连「取消」按钮的 IPC
 * 都收不到，除了强杀进程没有任何办法。搬进 worker 后主进程永远可响应，
 * 且 terminate 成为真正可行的中断手段（同步 WASM 没有别的打断方式）。
 *
 * 该驱动的固有限制（sql.js 设计决定，非 YoLen 实现）：
 * - 全内存：连接时完整加载到内存、关闭时写回磁盘，大文件（>100MB）不适合生产级场景。
 * - 单连接独占：同一 .db 的多个连接各持独立内存副本，A 的写入对 B 不可见直到 B 重连。
 * - 写后持久化：每次写操作与关闭连接时导出写回文件；导入事务内不逐批落盘，COMMIT 成功后落盘一次。
 * - 查询超时 / 取消 = **终止 worker 并让连接失效**，用户需重新连接（已提交数据不丢：
 *   写操作后立即落盘）。这是同步 WASM 的唯一可行中断方式，见 sqlite/host.ts。
 */

// 测试与外部调用沿用 connSqlite 的导入路径：实际判定逻辑在 sqlite/classify.ts
// （worker 也要用，不能留在依赖 electron 的本文件里）
export { isReadStatement, isWriteCteStatement } from './sqlite/classify';

/** 创建 SQLite 连接：文件路径作为 database，全部数据在内存中操作，写入后持久化 */
export async function createSqliteConnection(
  config: DbConnectionConfig
): Promise<ActiveConnection> {
  const rawPath = config.filePath?.trim();
  if (!rawPath) throw new Error('SQLite 连接缺少文件路径');

  // 路径安全校验：规范化为绝对路径，拒绝明显的路径穿越。
  // 按路径段精确匹配 '..'（而非 includes('..')）：避免误伤 C:\my..dir\db.db 这类合法目录名
  const filePath = isAbsolute(rawPath) ? rawPath : resolve(rawPath);
  if (filePath.split(/[\\/]/).includes('..')) {
    throw new Error(`SQLite 文件路径不允许包含路径穿越（..）：${rawPath}`);
  }

  // 路径存在性检查：
  // - 路径不存在：检查父目录是否存在（提前报错而非等到首次写入才失败）
  // - 路径存在：必须是普通文件（目录/设备文件 readFile 会抛 EISDIR，需给出明确提示）
  if (existsSync(filePath)) {
    let isFile = false;
    try {
      isFile = statSync(filePath).isFile();
    } catch {
      // stat 失败（权限/设备错误）由后续 readFile 自然报错
    }
    if (!isFile) {
      throw new Error(`SQLite 路径不是数据库文件（指向目录或特殊设备）：${filePath}`);
    }
  } else {
    const parentDir = dirname(filePath);
    try {
      statSync(parentDir);
    } catch {
      throw new Error(`SQLite 文件的父目录不存在：${parentDir}`);
    }
  }

  // 驱动目录在主线程算好传给 worker（worker 里拿不到 electron.app）
  const host = await SqliteHost.open({
    driverDir: driversNodeModulesDir(),
    filePath
  });

  /**
   * host 失效（超时 / 取消 / 线程崩溃）后把连接从池里摘掉并广播。
   *
   * 必须摘：连接对象只是 host 的一层壳，host 死了它还留在 connections 里就是「假活」——
   * 侧栏状态点继续亮着，用户对着一条死连接反复操作，每次都要撞一次超时才明白发生了什么。
   * 摘掉后状态点实时熄灭，下一次 DB_CONNECT 会按「未连接」正常重建。
   * （引用比对防误删：同一 id 可能已被新连接顶替）
   */
  let self: ActiveConnection | null = null;
  const dropIfFailed = (): void => {
    if (!host.failed || !self || connections.get(config.id) !== self) return;
    // 复用 disconnect：一并清理 ownerRegistry 归属并广播，避免残留无主连接
    void disconnect(config.id);
  };

  self = {
    kind: 'sqlite',
    host: filePath,
    // SQLite 无端口概念， port 复用为 0
    port: 0,
    close: async () => {
      // 关闭前将内存数据库写回文件，避免用户编辑后断开连接丢失未保存的修改。
      // host.close 保证线程一定被终止，失败原因在此留痕（调用方 disconnect 会吞掉异常）
      try {
        await host.close();
      } catch (error) {
        console.error(`[sqlite] 关闭前持久化失败（${filePath}）:`, messageOf(error));
        dropIfFailed();
      }
    },
    ping: async () => {
      // 顺带验证 worker 仍然活着：超时 / 取消后 host 已失效，这里会立刻抛错，
      // 让 DB_CONNECT 的幂等探测走「断开重建」而不是复用一条死连接
      await host.query('SELECT 1', []);
    },
    query: async (sql, params, _options, cancelHooks) => {
      // 中断 = 终止 worker（同步 WASM 无法打断在途语句），连接随之失效。
      // 注册到本次查询专属的取消钩子：并发查询各自持有句柄，取消不会误伤别人的查询
      cancelHooks?.registerCancel(() => {
        host.abort('查询已取消');
      });

      const bound = (params ?? []) as unknown[];
      try {
        if (isReadStatement(sql)) {
          return await host.query(sql, bound);
        }
        // 写路径：先执行，再单独落盘——落盘的超时预算与查询不同（导出大库可能远慢于 30s）
        const { rowCount } = await host.exec(sql, bound);
        await host.persist();
        return { fields: [], rows: [], rowCount };
      } catch (error) {
        // 失败原因是 host 失效（而非 SQL 本身有错）：摘连接，让 UI 立刻反映真实状态
        dropIfFailed();
        throw error;
      }
    },
    listDatabases: async () => {
      // SQLite 文件即数据库；侧栏「库」层展示固定主库名 main
      return ['main'];
    },
    listTables: async () => {
      try {
        return await host.listTables();
      } catch (error) {
        dropIfFailed();
        throw error;
      }
    },
    createDatabase: async () => {
      // SQLite 建库即创建/打开文件，已在连接时完成；这里只刷新文件
      await host.persist();
    },
    /** 导入事务：worker 内 BEGIN/COMMIT/ROLLBACK，事务内不落盘，COMMIT 成功后落盘一次 */
    beginTransaction: async () => {
      try {
        return await host.transaction();
      } catch (error) {
        dropIfFailed();
        throw error;
      }
    }
  };
  return self;
}
