import { app, ipcMain } from 'electron';
import { mkdir, open, readFile, readdir, rename, unlink } from 'fs/promises';
import { join } from 'path';
import { IpcChannels } from '@shared/types/ipc';
import { messageOf } from '@shared/utils';
import { STORE_ALLOWED_KEYS, STORE_ALLOWED_KEY_PREFIXES } from '@shared/types/settings';

/**
 * 通用键值存储：**一键一文件**，落在 userData/store/<key>.json。
 * 与渲染层 localStorage 双写配合，解决 dev 端口切换 / 打包后 origin
 * 变化导致的 localStorage 数据"丢失"问题（localStorage 按 origin 隔离）。
 *
 * 为什么不再用单个 yolen-store.json（旧实现，已迁移）：
 * 1. **写放大**：改一个键要 read-modify-write + 重写整个文件；列宽这类高频键会把它变成
 *    「每写一个键都重写全部配置」。分键后每次写入只碰一个几十字节的文件。
 * 2. **损坏半径**：单文件下任意字节损坏会让整份配置（连接/历史/设置）一起读不出来。
 * 3. **原子性**：单文件直接 writeFile —— 断电/崩溃卡在写的中途就是截断的文件；
 *    本模块改为「写临时文件 → fsync → rename」原子替换（同目录 rename 同一文件系统内原子）。
 * 4. **静默清空**：旧实现在解析失败时回退成空对象，用户的下一次任意写入就会把整个文件
 *    覆写成「只剩这一个键」，造成整份配置丢失且无任何报错。现在损坏文件会被备份保留，
 *    且只影响该键，下一次写入自然修复。
 */
const STORE_DIR = 'store';
/** 旧版单文件存储（迁移来源；迁移后原地保留为 .bak 供回退） */
const LEGACY_STORE_FILE = 'yolen-store.json';
/** 单值序列化后大小上限（防异常/被攻陷的渲染层写超大 JSON 填满磁盘） */
const MAX_VALUE_BYTES = 5 * 1024 * 1024;
/** 键长度上限：键会参与文件名，防超长键撑爆路径长度限制 */
const MAX_KEY_LEN = 512;
/** 单次批量读取的键数量上限（防被攻陷渲染层用超长数组占用主进程 IO） */
const MAX_LOAD_MANY_KEYS = 200;
/** 前缀枚举读取的结果条数上限（同上；动态键本应是「每连接几条」的量级） */
const MAX_PREFIX_KEYS = 500;

function storeDir(): string {
  return join(app.getPath('userData'), STORE_DIR);
}

/**
 * 键 → 文件名（纯函数，供单测覆盖转义规则）。
 * 用 encodeURIComponent 而非直接拼接：动态键（如 db.colwidths.<connId>.<table>）的尾部
 * 来自渲染层传入的表名，直接拼路径可能被 `/`、`\`、`:`、`..` 穿越到存储目录之外。
 *
 * 编码必须**单射**（不同键绝不能落到同一文件，否则会互相覆盖）——encodeURIComponent 满足，
 * 但它按 RFC 3986 保留 `! ' ( ) * ~` 不转义，其中 `*` 是 Windows 非法文件名字符，补转义。
 * 另外文件名恒以 `.json` 结尾且键白名单全部带命名空间前缀（`db.…` / `api.…` / `settings`），
 * 因此不会撞上 Windows 保留设备名（CON / NUL / COM1 等）。
 */
export function storeFileName(key: string): string {
  const encoded = encodeURIComponent(key).replace(
    /\*/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${encoded}.json`;
}

function keyFile(key: string): string {
  return join(storeDir(), storeFileName(key));
}

let dirReady: Promise<void> | null = null;
function ensureStoreDir(): Promise<void> {
  dirReady ??= mkdir(storeDir(), { recursive: true })
    .then(() => undefined)
    .catch((error: unknown) => {
      // 失败不缓存，下次调用重试
      dirReady = null;
      throw error;
    });
  return dirReady;
}

/** 合法存储 key 白名单（单一事实源在 shared/types/settings.ts，新增键只需改那一处） */
const ALLOWED_KEYS = new Set<string>(STORE_ALLOWED_KEYS);

function isAllowedKey(key: string): boolean {
  if (ALLOWED_KEYS.has(key)) return true;
  return STORE_ALLOWED_KEY_PREFIXES.some((prefix: string) => key.startsWith(prefix));
}

/** key 形状校验：非空字符串且不超长（§5.2 #1/#2） */
function isValidKey(key: unknown): key is string {
  return typeof key === 'string' && key.trim() !== '' && key.length <= MAX_KEY_LEN;
}

interface StoreEntry {
  /** 磁盘上是否存在该键的有效数据 */
  found: boolean;
  value: unknown;
}

/**
 * 读取单个键。
 * - 文件不存在 → found=false（"没有数据"，不是"数据是 null"）
 * - 内容损坏 → 另存 .corrupt-<时间戳>.bak 后返回 found=false：绝不静默当成空值再写回，
 *   也绝不因为一个键坏掉就丢弃其余键
 */
async function readKey(key: string): Promise<StoreEntry> {
  const file = keyFile(key);
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`[store] 读取失败（${key}）:`, messageOf(error));
    }
    return { found: false, value: null };
  }
  try {
    const parsed = JSON.parse(raw) as { k?: unknown; v?: unknown } | null;
    // 键写入文件内一并保存：文件名是转义结果，靠它反推不可靠；不匹配视为无数据
    if (!parsed || parsed.k !== key) return { found: false, value: null };
    return { found: true, value: parsed.v ?? null };
  } catch {
    const backup = `${file}.corrupt-${Date.now()}.bak`;
    await rename(file, backup).catch(() => undefined);
    console.error(`[store] 存储文件损坏，已备份为 ${backup}（该键按无数据处理）`);
    return { found: false, value: null };
  }
}

/** 原子写入：临时文件 → fsync → rename 替换 */
async function writeKey(key: string, value: unknown): Promise<void> {
  await ensureStoreDir();
  const file = keyFile(key);
  // 临时文件放在目标同目录：跨文件系统的 rename 会退化成「复制+删除」，失去原子性
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tmp, 'w');
  try {
    try {
      await handle.writeFile(JSON.stringify({ k: key, v: value }), 'utf-8');
      // 先落盘再改名：否则断电时可能 rename 已生效而数据仍在页缓存，得到空文件
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } catch (error) {
    // 写盘/同步/rename 任一步失败都清掉临时文件（磁盘满时每次写入残留一个 .tmp 会越积越多）
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

async function deleteKey(key: string): Promise<void> {
  try {
    await unlink(keyFile(key));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * 单键写串行队列：同一键的并发写入按到达顺序落盘（rename 本身是原子的，不会写出半截文件，
 * 这里只保证"后到的写入不会被先到的覆盖"）。按 key 分队列而非全局串行：
 * 一个慢写不会阻塞其它键。
 */
const writeChains = new Map<string, Promise<void>>();

function enqueueWrite(key: string, task: () => Promise<void>): Promise<void> {
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.then(task);
  const guarded = next.catch(() => undefined);
  writeChains.set(key, guarded);
  void guarded.then(() => {
    // 结算后摘除（期间若无新写入排队），防键空间增长时该 map 无界膨胀
    if (writeChains.get(key) === guarded) writeChains.delete(key);
  });
  return next;
}

let migration: Promise<void> | null = null;

/**
 * 一次性迁移：旧版把全部键塞在 userData/yolen-store.json。
 * 磁盘上已有同名键文件时以文件为准（更晚写入）；迁移完成后原文件原地改名为 .bak 保留，
 * 不做删除 —— 万一迁移有遗漏，用户还能手工找回。
 */
async function migrateLegacyStore(): Promise<void> {
  const legacy = join(app.getPath('userData'), LEGACY_STORE_FILE);
  let raw: string;
  try {
    raw = await readFile(legacy, 'utf-8');
  } catch {
    return; // 旧文件不存在：全新安装，无需迁移
  }
  try {
    const map = JSON.parse(raw) as Record<string, unknown>;
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [key, value] of Object.entries(map)) {
        if (!isAllowedKey(key)) continue;
        if ((await readKey(key)).found) continue;
        await writeKey(key, value);
      }
    }
  } catch (error) {
    // 旧文件解析失败：原地保留不删（交给人工排查），不阻断新存储使用
    console.error('[store] 旧存储文件解析失败，未迁移:', messageOf(error));
    return;
  }
  await rename(legacy, `${legacy}.bak`).catch(() => undefined);
  console.log('[store] 已迁移为分键存储，旧文件保留为 yolen-store.json.bak');
}

/** 迁移只执行一次（并发调用共享同一 promise） */
function ensureMigrated(): Promise<void> {
  migration ??= migrateLegacyStore().catch((error: unknown) => {
    // 迁移失败不阻断读写：新存储目录照常工作
    console.error('[store] 存储迁移失败（继续使用分键存储）:', messageOf(error));
  });
  return migration;
}

/**
 * 读取单个键（主进程内部模块使用，如 proxy.ts 读取 settings 代理配置）。
 * 与 STORE_LOAD 通道同一套规则：非法 / 白名单外的 key 一律返回 null。
 * 抽成函数而非让内部模块重读磁盘：写监听（见 onStoreWrite）与读原语必须对同一份解码逻辑，
 * 两边各写一份必然漂移。
 */
export async function readStoreValue(key: string): Promise<unknown> {
  // 与 STORE_SAVE 一致的白名单校验：非法/越权 key 一律返回 null
  // （防 `__proto__`/`constructor` 等原型键泄漏内部对象）
  if (!isValidKey(key) || !isAllowedKey(key)) {
    return null;
  }
  await ensureMigrated();
  return (await readKey(key)).value ?? null;
}

/** 存储写入监听器：键名 → 回调（键写入成功后同步触发） */
type StoreWriteListener = (key: string) => void;

const writeListeners = new Set<StoreWriteListener>();

/**
 * 注册存储写入监听。
 * 用途：主进程内部模块的配置缓存（如代理 dispatcher）需要在渲染层改配置后立即失效，
 * 否则只能靠 TTL 轮询——用户改完设置要等一轮才生效。
 * 监听器抛错只记录日志，不影响写入方（配置写入不该因为某个消费者出错而失败）。
 */
export function onStoreWrite(listener: StoreWriteListener): void {
  writeListeners.add(listener);
}

function notifyStoreWrite(key: string): void {
  for (const listener of writeListeners) {
    try {
      listener(key);
    } catch (error) {
      console.error(`[store] 写入监听器异常（${key}）:`, messageOf(error));
    }
  }
}

/**
 * 写入单个键（主进程内部模块使用，如 sshKnownHosts 记录主机公钥指纹）。
 * 与 STORE_SAVE 通道共用同一条写入路径（白名单 + 大小上限 + 单键串行 + 原子写 + 写监听）：
 * 内部模块若各自直写文件，白名单与原子性保证会在第二处实现里悄悄退化。
 */
export async function writeStoreValue(key: string, value: unknown): Promise<void> {
  if (!isValidKey(key)) {
    throw new Error('存储键不能为空或过长');
  }
  // 白名单校验：被攻陷渲染层不能写入任意 key 污染配置（与 persist.ts FILE_KEYS 对齐）
  if (!isAllowedKey(key)) {
    throw new Error(`存储键不在白名单内：${key}`);
  }
  // 大小限制：防异常数据撑爆 userData 磁盘
  const serialized = JSON.stringify(value);
  if (serialized !== undefined && serialized.length > MAX_VALUE_BYTES) {
    throw new Error('存储值过大（超过 5MB），已拒绝写入');
  }
  await ensureMigrated();
  await enqueueWrite(key, async () => {
    // null 表示「删除该键」（persist.ts 的 removePersisted / secureStore 的移除路径）：
    // 直接删文件，避免删掉的键在存储目录里留下空壳
    if (value === null || value === undefined) await deleteKey(key);
    else await writeKey(key, value);
  });
  // 落盘完成后通知监听方（串行队列保证此刻磁盘已是新值，监听方重读不会读到旧数据）
  notifyStoreWrite(key);
}

/** 文件名 → 键（storeFileName 的逆运算；解不出来就跳过，不信任目录内容） */
function keyFromFileName(name: string): string | null {
  if (!name.endsWith('.json')) return null;
  try {
    return decodeURIComponent(name.slice(0, -'.json'.length));
  } catch {
    return null;
  }
}

/**
 * 按前缀读取全部键（动态键的启动恢复）。
 *
 * 为什么需要它：`ssh.forwards.<connId>` 这类键名带连接 id，渲染层启动时**无法先验枚举**，
 * 于是它们虽然被 persistLocal 双写到了 userData 文件，换开发端口 / 打包后 origin 变化
 * 却永远读不回来 —— 表现为「端口转发规则凭空消失」，而磁盘上明明还有。
 * 只能由主进程扫一遍存储目录反查。
 *
 * 安全：前缀本身必须是白名单前缀的后代（否则 `db.` 这种过宽前缀能一把拉走全部连接配置），
 * 且每个键仍走 isAllowedKey + readKey（readKey 会核对文件内记录的键名，防文件名伪造）。
 */
async function readKeysByPrefix(prefix: string): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  if (prefix.length > MAX_KEY_LEN) return result;
  if (!STORE_ALLOWED_KEY_PREFIXES.some((allowed) => prefix.startsWith(allowed))) return result;
  await ensureMigrated();
  let names: string[];
  try {
    names = await readdir(storeDir());
  } catch {
    // 目录尚不存在 = 全新安装，没有可恢复的键
    return result;
  }
  for (const name of names) {
    if (Object.keys(result).length >= MAX_PREFIX_KEYS) break;
    const key = keyFromFileName(name);
    if (!key || !key.startsWith(prefix) || !isAllowedKey(key)) continue;
    const entry = await readKey(key);
    if (entry.found) result[key] = entry.value;
  }
  return result;
}

export function registerStoreHandlers(): void {
  ipcMain.handle(IpcChannels.STORE_LOAD, (_event, key: string): Promise<unknown> =>
    readStoreValue(key)
  );

  /**
   * 批量读取：启动时同步多个键只需一次 IPC 往返。
   * 旧实现每个键一次 STORE_LOAD，而首帧前同步的 4 个关键键就串在「渲染前」这条最长路径上。
   */
  ipcMain.handle(
    IpcChannels.STORE_LOAD_MANY,
    async (_event, keys: unknown): Promise<Record<string, unknown>> => {
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_LOAD_MANY_KEYS) {
        return {};
      }
      await ensureMigrated();
      const result: Record<string, unknown> = {};
      for (const key of keys) {
        // 逐键校验白名单：批量入口不能成为绕过白名单的口子
        if (!isValidKey(key) || !isAllowedKey(key)) continue;
        const entry = await readKey(key);
        if (entry.found) result[key] = entry.value;
      }
      return result;
    }
  );

  /**
   * 前缀枚举读取：动态键（`ssh.forwards.<connId>` / `db.colwidths.<connId>.<table>`）
   * 的启动恢复入口。前缀合法性在 readKeysByPrefix 内部校验。
   */
  ipcMain.handle(
    IpcChannels.STORE_LOAD_PREFIX,
    (_event, prefix: unknown): Promise<Record<string, unknown>> =>
      typeof prefix === 'string' && prefix !== '' ? readKeysByPrefix(prefix) : Promise.resolve({})
  );

  ipcMain.handle(IpcChannels.STORE_SAVE, (_event, key: string, value: unknown): Promise<void> =>
    writeStoreValue(key, value)
  );
}
