import { BrowserWindow, dialog, ipcMain, safeStorage } from 'electron';
import { resolve, isAbsolute } from 'path';
import { ENC_PREFIX, messageOf } from '@shared/utils';
import { isTrustedSender } from '../../security/trust';
import { onRendererContextLost, registerQuitCleanup } from '../../lifecycle';
import { DB_DRIVERS } from '../../../drivers/registry';
import { ensureDriver, isDriverInstalled } from '../../../drivers/install';
import { clearDriverCache } from '../../../drivers/loader';
import {
  IpcChannels,
  SettingKeys,
  type DbConnectionConfig,
  type DbConnectResult,
  type DbKind
} from '@shared/types';
import {
  bindConnectionOwner,
  connecting,
  connectionIdsOwnedBy,
  connections,
  disconnect,
  disconnectWhileConnecting,
  broadcastConnectedIds,
  credentialFingerprintOf,
  dbTlsFingerprint,
  QUERY_TIMEOUT_MS,
  withTimeout
} from './util';
import { friendlyDbError } from './errors';
import { createConnection } from './conn';
import { registerDbMetaHandlers } from './meta';
import { registerDbOpsHandlers } from './ops';
import { registerDbImportHandlers } from './import';
import { checkConnectConfig, checkId } from './validate';

const DECRYPT_ALLOWED_KEYS = new Set([
  'yolen.api.requests',
  'yolen.api.history',
  'yolen.api.environments',
  'yolen.api.env',
  SettingKeys.PROXY_PASSWORD
]);

/**
 * 数据库 IPC 处理器注册中心。
 * 本文件：驱动管理 / 连接生命周期 / 敏感存储加解密；
 * 元数据类（库/表/schema/字段/注释/DDL/建库）在 meta.ts，执行类（SQL 查询/Mongo/ES 写）在 ops.ts。
 */
export function registerDatabaseHandlers(): void {
  // —— 驱动管理 ——
  ipcMain.handle(IpcChannels.DB_ENSURE_DRIVER, async (_event, kind: DbKind) => {
    // 白名单校验：Object.hasOwn 避免 toString 等原型链属性命中（含非字符串）
    if (typeof kind !== 'string' || !Object.hasOwn(DB_DRIVERS, kind)) {
      return { ok: false, error: `不支持的驱动类型: ${String(kind)}` };
    }
    try {
      const res = await ensureDriver(DB_DRIVERS[kind]);
      // 重新下载后使已缓存的旧驱动模块失效（升级后加载新版本）
      if (res.ok) clearDriverCache();
      return res;
    } catch (error) {
      return { ok: false, error: friendlyDbError(error, kind) };
    }
  });

  ipcMain.handle(IpcChannels.DB_LIST_DRIVERS, (): DbKind[] => {
    return (Object.keys(DB_DRIVERS) as DbKind[]).filter((kind) =>
      isDriverInstalled(DB_DRIVERS[kind])
    );
  });

  // 已建立的连接池（id 列表）：渲染层挂载时拉取，弥补 HMR/重载丢状态
  ipcMain.handle(IpcChannels.DB_LIST_CONNECTED, (): string[] => [...connections.keys()]);

  // 选择 SQLite 数据库文件（文件对话框）：返回选中文件路径；取消返回空串
  ipcMain.handle(IpcChannels.DB_PICK_SQLITE_FILE, async (): Promise<string> => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const opts = {
      title: '选择 SQLite 数据库文件',
      properties: ['openFile'] as Array<'openFile'>,
      filters: [
        { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    };
    if (win) {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, opts);
      return canceled || !filePaths[0] ? '' : filePaths[0];
    }
    const { canceled, filePaths } = await dialog.showOpenDialog(opts);
    return canceled || !filePaths[0] ? '' : filePaths[0];
  });

  // —— 元数据类（列表 / 字段 / 注释 / DDL / 建库） ——
  registerDbMetaHandlers();

  // —— 连接生命周期 ——
  ipcMain.handle(
    IpcChannels.DB_TEST,
    async (event, config: DbConnectionConfig): Promise<DbConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      // 配置校验（结构/白名单/类型/长度/端口范围），失败直接返回
      const configError = checkConnectConfig(config);
      if (configError) return { ok: false, error: configError };
      try {
        const conn = await createConnection(config);
        await conn.close();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, config.kind) };
      }
    }
  );

  ipcMain.handle(
    IpcChannels.DB_CONNECT,
    async (event, config: DbConnectionConfig): Promise<DbConnectResult> => {
      if (!isTrustedSender(event)) return { ok: false, error: '拒绝访问：来源不可信' };
      const configError = checkConnectConfig(config);
      if (configError) return { ok: false, error: configError };
      // 幂等 + 并发去重：
      // 1) 已连接且配置一致 → 直接成功（树展开与双击表并发 connectDb 不会先断后建互相踩）
      // 2) 连接建立中 → 复用同一 in-flight promise，避免并发 createConnection 重复建连接泄漏
      const owner = event.sender;
      const existing = connections.get(config.id);
      if (existing) {
        // SQLite 为文件型连接：connSqlite 内部把 filePath resolve 成绝对路径存入 existing.host，
        // 此处对 config.filePath 做同样规范化后再比较，避免相对路径每次都不匹配导致反复重连
        const sqlitePath = config.filePath?.trim();
        const hostMatch =
          existing.kind === 'sqlite'
            ? sqlitePath
              ? existing.host === (isAbsolute(sqlitePath) ? sqlitePath : resolve(sqlitePath))
              : existing.host === config.host
            : existing.host === config.host;
        // 解密失败（系统密钥变更等）时得空串，强制判定为不一致 → 走重建并暴露真实原因
        let credentialFingerprint = '';
        try {
          credentialFingerprint = credentialFingerprintOf(config);
        } catch {
          // 保持空串：解密失败本身已由上面的注释说明，无需再次赋值
        }
        const same =
          Boolean(credentialFingerprint) &&
          existing.kind === config.kind &&
          hostMatch &&
          existing.port === config.port &&
          existing.user === config.user &&
          // SSH 隧道是连接级配置：用户改了隧道选择（换/去掉）后必须重建，否则会复用旧隧道地址
          (existing.sshConnId ?? '') === (config.sshConnId?.trim() ?? '') &&
          // SSL 是连接级配置（建连时生效）：PG/MSSQL/ClickHouse/MySQL（HTTPS URL/证书策略）变更后必须重建；其余类型无该配置恒相等
          (existing.ssl ?? false) === Boolean(config.ssl) &&
          // TLS 校验策略/证书链同样是连接级配置：变更后必须重建，否则旧连接继续按旧策略工作
          (existing.tlsFingerprint ?? '') === dbTlsFingerprint(config) &&
          // 凭据（密码 / token / mTLS 私钥）变更必须重建，否则改密后旧连接仍可用
          existing.credentialFingerprint === credentialFingerprint &&
          // PG 连接绑定单一数据库、Oracle 绑定 service name：变更后必须重建
          // （MSSQL 连接池固定 master；ClickHouse 连接无库绑定，无此约束）
          // databases 允许缺省/空数组（见 validate.ts 的 checkConnectConfig）：此时无法判定绑定库，
          // 按「不一致」处理（宁可重建，也不复用可能指向他库的连接）
          ((existing.kind !== 'postgres' && existing.kind !== 'oracle') ||
            (Array.isArray(config.databases) && existing.database === config.databases[0]));
        if (same) {
          // 缓存命中不代表连接真的活着（服务端关闭/网络断开后条目仍在池中）：
          // 活性探测失败 → 断开旧连接走新建流程，杜绝“假成功”
          try {
            // 探测统一加超时竞态兜底：驱动 ping 卡死时不得让 DB_CONNECT 永久挂起
            if (existing.ping) {
              await withTimeout(existing.ping(), QUERY_TIMEOUT_MS, '连接活性探测');
            }
            // 归属改记为本次发起方：同一 id 被别的窗口复用时，回收要跟着新的持有者走
            bindConnectionOwner(config.id, owner);
            return { ok: true };
          } catch (error) {
            console.error(
              `[db] 连接活性探测失败（${config.name ?? config.host}），正在重建:`,
              messageOf(error)
            );
            await disconnect(config.id);
          }
        } else {
          await disconnect(config.id);
        }
      }
      let inflight = connecting.get(config.id);
      if (!inflight) {
        inflight = (async () => {
          try {
            // 本次是新的建连意图：清掉历史断开意向（上一次建连期间断开失败遗留的登记）
            disconnectWhileConnecting.delete(config.id);
            const conn = await createConnection(config);
            connections.set(config.id, conn);
            // 归属登记：绑定到发起本次连接的渲染上下文。建连期间上下文被销毁（关窗/刷新）时
            // 立即回收，避免留下一条没有任何 UI 能操作、也不随窗口释放的连接。
            bindConnectionOwner(config.id, owner);
            if (owner.isDestroyed()) {
              await disconnect(config.id);
              throw new Error('窗口已关闭，连接已取消');
            }
            // 建连期间用户已请求断开：入池后立即回收（否则断开请求被静默吞掉）
            if (disconnectWhileConnecting.has(config.id)) {
              disconnectWhileConnecting.delete(config.id);
              await disconnect(config.id);
              throw new Error('连接建立期间收到断开请求，连接已取消');
            }
            // 连接池变化推送到渲染层：侧栏状态点立即点亮（不依赖「当前连接」单点语义）
            broadcastConnectedIds();
          } catch (error) {
            // 连接失败不留半死连接；错误由调用方捕获
            connections.delete(config.id);
            bindConnectionOwner(config.id, undefined);
            throw error;
          }
        })();
        connecting.set(config.id, inflight);
        // 派生 promise 的 rejection 必须自接：`.finally()` 返回的是新 promise，
        // 调用方的 `await inflight` 只覆盖原 promise —— 派生 promise 的 unhandledRejection
        // 会被全局兜底（main/index.ts recordCrash）计为崩溃，60s 内 3 次建连失败 = app.exit(1)。
        inflight
          .then(
            () => {},
            () => {}
          )
          .finally(() => connecting.delete(config.id));
      }
      try {
        await inflight;
        return { ok: true };
      } catch (error) {
        return { ok: false, error: friendlyDbError(error, config.kind) };
      }
    }
  );

  ipcMain.handle(IpcChannels.DB_DISCONNECT, (_event, id: string) => {
    // id 校验：非法输入不抛错（断开为幂等操作，直接忽略）
    if (checkId(id)) return;
    return disconnect(id);
  });

  // 连接是否已建立（供渲染层判断是否需要自动连接）
  ipcMain.handle(IpcChannels.DB_IS_CONNECTED, (_event, id: string): boolean => {
    return !checkId(id) && connections.has(id);
  });

  // —— 执行类（SQL 查询 / MongoDB / Elasticsearch 写操作） ——
  registerDbOpsHandlers();

  // —— 数据导入（CSV / Excel 分批写入） ——
  registerDbImportHandlers();

  // —— 敏感字符串加解密（safeStorage：Windows DPAPI / macOS Keychain / Linux keyring） ——
  // 通用安全通道：db / ssh / mq / api 的凭据加密统一走这里（不按模块分通道，避免跨模块依赖）
  ipcMain.handle(IpcChannels.SECURITY_ENCRYPT_SECRET, (event, plain: string) => {
    if (!isTrustedSender(event)) return plain;
    // 类型校验：非字符串入参直接原样返回，杜绝 encryptString(非 string) 抛 TypeError
    if (typeof plain !== 'string') return plain;
    // 系统安全存储不可用时**不静默明文回退**：原样返回明文 + 渲染层经
    // SECURITY_ENCRYPTION_AVAILABLE 探测后给出明确警告（见各连接弹窗与 secureStore）
    if (!plain || !safeStorage.isEncryptionAvailable()) return plain;
    // 明文长度上限：防渲染层用超大字符串消耗主进程 CPU/内存
    if (plain.length > 1_000_000) return plain;
    return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64');
  });
  ipcMain.handle(IpcChannels.SECURITY_DECRYPT_SECRET, (event, key: string, value: string) => {
    if (!isTrustedSender(event)) return value;
    // 类型校验：key/value 非字符串直接原样返回，杜绝 value.startsWith 抛 TypeError
    if (typeof key !== 'string' || typeof value !== 'string') return value;
    // 仅允许解密渲染层自身加密存储的 api/代理密文（按 key 白名单），
    // 杜绝被攻陷渲染层用本通道还原 db.connections 等连接密码明文
    if (!DECRYPT_ALLOWED_KEYS.has(key) || !value.startsWith(ENC_PREFIX)) return value;
    if (value.length > 1_400_000) return value; // 对应 1MB 明文 base64 上限
    try {
      return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
    } catch {
      return value;
    }
  });
  // 系统安全存储可用性（渲染层在保存凭据前探测，不可用时提示「将以明文保存」）
  ipcMain.handle(IpcChannels.SECURITY_ENCRYPTION_AVAILABLE, (): boolean =>
    safeStorage.isEncryptionAvailable()
  );

  // —— 连接回收 ——
  // 渲染上下文失效（关窗 / 整页刷新 / 渲染进程崩溃）时按归属回收其发起的连接
  onRendererContextLost((contents) => {
    for (const id of connectionIdsOwnedBy(contents)) void disconnect(id);
  });
  // 应用退出时关闭全部数据库连接，并**等待**关闭完成（最长 3s 兜底）：
  // 连接池的 close 要排空 TCP / 回滚未提交事务，不等结算就退出等于白关
  registerQuitCleanup(async () => {
    await Promise.allSettled([...connections.keys()].map((id) => disconnect(id)));
  });
}
