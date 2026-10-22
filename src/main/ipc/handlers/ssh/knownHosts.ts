import type { SshKnownHosts } from '@shared/types';
import { messageOf } from '@shared/utils';
import { hostKeyId, sanitizeKnownHosts } from '../../security/sshFingerprint';
import { readStoreValue, writeStoreValue } from '../store';

/**
 * 已知主机公钥记录（known_hosts）。
 *
 * 为什么需要它：ssh2 默认**不校验**主机公钥，任何能劫持 TCP 的中间人都能冒充目标服务器，
 * 用户的密码与私钥口令会被直接投递给攻击者。安全基线要求至少做到 TOFU
 * （首次使用即信任）：首次连接记录指纹，之后必须一致，不一致即拒绝并提示人工确认。
 *
 * 存储：复用主进程键值存储（userData/store/ssh.knownHosts.json），
 * 因而自动获得原子写、损坏备份、白名单校验与单键串行写入；
 * 指纹本身不是秘密（公钥的哈希），故不加密——真正需要保护的是私钥，那部分走 safeStorage。
 *
 * 纯函数（主机标识 / 指纹算法 / 记录形状清洗）在 ../sshFingerprint.ts：本文件依赖 store → electron，
 * 逻辑留在这里就无法被单测覆盖，而指纹算法一旦漂移会让所有既有主机集体连不上。
 */

/** 存储键（已在 shared/types/settings.ts 的 STORE_ALLOWED_KEYS 登记） */
const KNOWN_HOSTS_KEY = 'ssh.knownHosts';

/**
 * 记录条数上限。正常用户不会连几百台机器；超过即为异常增长
 * （例如被攻陷的渲染层用不同主机名灌爆存储），超出时按插入顺序淘汰最旧记录。
 */
const MAX_KNOWN_HOSTS = 500;

/**
 * 读取全部记录。
 * 读取失败（存储不可用）时返回空表而非抛错：主机指纹校验是安全增强，
 * 不该因为存储异常就把用户挡在所有服务器外面——此时退化为「每次连接都按首次处理」。
 */
export async function loadKnownHosts(): Promise<SshKnownHosts> {
  try {
    return sanitizeKnownHosts(await readStoreValue(KNOWN_HOSTS_KEY));
  } catch (error) {
    console.error('[ssh] 读取已知主机记录失败，本次按空记录处理:', messageOf(error));
    return {};
  }
}

/**
 * 读-改-写串行化：多个连接并发记录指纹时，若各自「读表 → 改 → 写回」会互相覆盖，
 * 导致先记录的那台机器指纹丢失（下次连接又被当首次信任）。
 * 存储层的单键串行只保证写入顺序，覆盖不了这个读-改-写的整体竞态。
 */
let mutateChain: Promise<unknown> = Promise.resolve();

function enqueueMutate<T>(task: () => Promise<T>): Promise<T> {
  const next = mutateChain.then(task, task);
  mutateChain = next.catch(() => undefined);
  return next;
}

/** 记录（或更新）某主机的公钥指纹 */
export async function rememberHostKey(
  host: string,
  port: number,
  fingerprint: string
): Promise<void> {
  await enqueueMutate(async () => {
    const table = await loadKnownHosts();
    const id = hostKeyId(host, port);
    // 已一致则不必写盘（避免每次连接都触发一次磁盘写入）
    if (table[id] === fingerprint) return;
    table[id] = fingerprint;
    const ids = Object.keys(table);
    if (ids.length > MAX_KNOWN_HOSTS) {
      // 淘汰最旧记录：对象属性顺序即插入顺序，删除最早的多余项
      for (const stale of ids.slice(0, ids.length - MAX_KNOWN_HOSTS)) delete table[stale];
    }
    await writeStoreValue(KNOWN_HOSTS_KEY, table);
  });
}

/** 清除某主机的指纹记录（服务器重装换密钥后，用户确认无误时调用） */
export async function forgetHostKey(host: string, port: number): Promise<void> {
  await enqueueMutate(async () => {
    const table = await loadKnownHosts();
    const id = hostKeyId(host, port);
    if (!(id in table)) return;
    delete table[id];
    await writeStoreValue(KNOWN_HOSTS_KEY, Object.keys(table).length > 0 ? table : null);
  });
}

/** 列出全部已记录主机（按主机标识排序，供 UI 展示与管理） */
export async function listKnownHosts(): Promise<Array<{ id: string; fingerprint: string }>> {
  const table = await loadKnownHosts();
  return Object.entries(table)
    .map(([id, fingerprint]) => ({ id, fingerprint }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
