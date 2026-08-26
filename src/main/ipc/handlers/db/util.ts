import { BrowserWindow, safeStorage } from 'electron';
import { ENC_PREFIX } from '@shared/utils';
import {
  IpcChannels,
  type DbConnectionConfig,
  type DbKind,
  type DbQueryOptions,
  type MongoWriteOp
} from '@shared/types';
import { DB_DRIVERS } from '../../../drivers/registry';
import { loadDriverModule } from '../../../drivers/loader';

/**
 * 数据库连接生命周期工具：连接池 / 密码解密 / 断开 / 广播 / 驱动加载。
 * 纯函数已拆出：错误脱敏与类型提示在 errors.ts，结果序列化与归一化在 serialize.ts。
 */

/** 解析连接密码：加密存储的值（enc: 前缀）解密为明文，否则原样返回 */
export function resolvePassword(password: string): string {
  if (password.startsWith(ENC_PREFIX)) {
    try {
      return safeStorage.decryptString(Buffer.from(password.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      // 解密失败（换机器/系统密钥变更）：抛明确错误，绝不把密文原文当密码发给驱动
      throw new Error('凭据解密失败（系统密钥已变更？），请重新保存连接密码');
    }
  }
  return password;
}

export interface ActiveConnection {
  kind: DbKind;
  /** 连接配置快照（幂等重连比较用） */
  host?: string;
  port?: number;
  user?: string;
  /** 实际绑定的默认库（PostgreSQL 连接固定单库，用于多库校验） */
  database?: string;
  /** 是否启用 SSL（PostgreSQL 建连时生效；编辑连接后幂等比较用） */
  ssl?: boolean;
  close: () => Promise<void>;
  /** 活性探测：重连/复用前验证连接真实可用（未实现则视为可用） */
  ping?: () => Promise<void>;
  query: (
    sql: string,
    params?: unknown[],
    options?: DbQueryOptions
  ) => Promise<{
    fields: string[];
    rows: Record<string, unknown>[];
    rowCount: number;
    /** MongoDB/ES 分页：是否还有更多 */
    hasMore?: boolean;
  }>;
  /** 类型特有：列出库 / 索引（redis / mongodb / es 各自实现；mysql / pg 走 query SQL） */
  listDatabases?: () => Promise<string[]>;
  /**
   * 类型特有：列出库下的表 / 集合 / keys（同上）。
   * Redis 键较多时返回 { items, truncated } 携带截断标记（渲染层树提示仅显示前 N 个 key）。
   */
  listTables?: (database: string) => Promise<string[] | { items: string[]; truncated?: boolean }>;
  /** 类型特有：新建数据库（mongodb 建集合隐式建库 / es 建索引；mysql/pg 走 query SQL） */
  createDatabase?: (name: string) => Promise<void>;
  /** MongoDB 文档写操作（insert / update / delete，仅 mongodb 实现） */
  mongoWrite?: (
    op: MongoWriteOp,
    db: string,
    collection: string,
    payload: unknown
  ) => Promise<{ count: number }>;
  /** Elasticsearch 文档/索引写操作（index / update / delete / deleteIndex，仅 es 实现） */
  esWrite?: (
    op: 'insert' | 'update' | 'delete' | 'deleteIndex',
    index: string,
    payload: unknown
  ) => Promise<{ count: number }>;
}

/** 活跃连接池：id → 连接（主进程常驻，按配置 id 管理） */
export const connections = new Map<string, ActiveConnection>();
/** 连接建立中（id → in-flight promise）：并发 connectDb 复用同一建立过程，避免重复建连接泄漏 */
export const connecting = new Map<string, Promise<void>>();

/**
 * 驱动统一管理（见 src/main/drivers/）：
 * 点击「下载驱动」→ 从官方 npm registry 安装官方驱动包（DB_DRIVERS 仅维护官方包名 + 版本范围）；
 * 加载 → createRequire 直接加载官方包（依赖随包安装到 userData/drivers/node_modules）。
 */

/** 加载驱动模块（未安装时抛出提示）；缓存由 drivers/loader 统一管理 */
export function loadDriver(kind: DbKind): unknown {
  return loadDriverModule(DB_DRIVERS[kind]);
}

export async function disconnect(id: string): Promise<void> {
  const conn = connections.get(id);
  if (conn) {
    connections.delete(id);
    // 连接池变化推送到渲染层：服务端掉线/主动断开后，侧栏状态点实时熄灭（杜绝假活）
    broadcastConnectedIds();
    try {
      await conn.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

/** 广播「已建立连接池」变化到渲染层（连接建立/断开/掉线后调用；负载为当前在线连接 id 列表） */
export function broadcastConnectedIds(): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.DB_CONNECTED_CHANGED, [...connections.keys()]);
  }
}

export function buildConnectOptions(config: DbConnectionConfig) {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    // 加密存储的密码在此解密
    password: resolvePassword(config.password),
    // 以选定的第一个数据库作为连接默认库（表查询可跨库，不受此限制）
    database: config.databases[0] ?? undefined
  };
}

/** 查询超时（毫秒）：mysql2 客户端侧上限，对齐 pg statement_timeout / mssql requestTimeout，防挂起占用连接 */
export const QUERY_TIMEOUT_MS = 30_000;
