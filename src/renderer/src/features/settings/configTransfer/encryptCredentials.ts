/**
 * 职责：配置导入写回前把连接/代理配置里的明文凭据统一加密成 enc: 密文。
 * 约束：只处理注册表中已登记的键；enc: 前缀是本机 safeStorage 密文，原样保留（换机需重填）；
 *       安全存储不可用或加密未产出密文时整次导入拒绝，绝不静默明文落盘。
 * 限制：不解密任何密文，也不改写未登记键；导入计划对象不被就地修改。
 */
import { SettingKeys } from '@shared/types';
import { ENC_PREFIX } from '@shared/utils';

/** 连接切片 key → 需加密的字段路径（第二项表示一层嵌套对象） */
const CONNECTION_SECRET_PATHS: Record<string, string[][]> = {
  'db.connections': [['password'], ['tlsCa'], ['tlsClientCert'], ['tlsClientKey']],
  'mq.connections': [['password'], ['tlsCa'], ['tlsClientCert'], ['tlsClientKey']],
  'ssh.connections': [['password'], ['privateKey'], ['jump', 'password'], ['jump', 'privateKey']]
};

/** 凭据加密通道（可注入，便于无 Electron 环境单测） */
export interface EncryptionApi {
  isEncryptionAvailable: () => Promise<boolean>;
  encryptSecret: (plain: string) => Promise<string>;
}

/** 加密产物：data 为替换后的新对象；error 非空表示调用方必须拒绝整个导入 */
export interface EncryptedImportData {
  data: Record<string, unknown>;
  /** 本次实际加密的字段数 */
  encrypted: number;
  warnings: string[];
  error?: string;
}

interface SecretSlot {
  /** 从 data 根开始的路径 */
  path: (string | number)[];
  value: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 收集所有非 enc: 的非空凭据字符串（连接切片 + settings 代理密码） */
function collectPlaintexts(data: Record<string, unknown>): SecretSlot[] {
  const slots: SecretSlot[] = [];
  const push = (path: (string | number)[], value: unknown) => {
    if (typeof value === 'string' && value !== '' && !value.startsWith(ENC_PREFIX)) {
      slots.push({ path, value });
    }
  };
  for (const [key, paths] of Object.entries(CONNECTION_SECRET_PATHS)) {
    const list = data[key];
    if (!Array.isArray(list)) continue;
    list.forEach((item, index) => {
      if (!isRecord(item)) return;
      for (const path of paths) {
        const nested = path.length === 1 ? item : item[path[0]];
        if (!isRecord(nested)) continue;
        push([key, index, ...path], nested[path[path.length - 1]]);
      }
    });
  }
  const settings = data.settings;
  if (isRecord(settings))
    push(['settings', SettingKeys.PROXY_PASSWORD], settings[SettingKeys.PROXY_PASSWORD]);
  return slots;
}

/** 沿 path 浅拷贝出一条新分支，避免改到导入计划对象（预览要复用同一份 plan） */
function setAtPath(root: unknown, path: (string | number)[], value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  if (Array.isArray(root)) {
    const copy = [...root];
    copy[head as number] = setAtPath(copy[head as number], rest, value);
    return copy;
  }
  if (isRecord(root)) {
    return { ...root, [head as string]: setAtPath(root[head as string], rest, value) };
  }
  return root;
}

/**
 * 把导入数据里的明文凭据替换为 enc: 密文；安全存储不可用或加密失败时返回 error 供拒绝导入。
 * @param data 导入计划中的 data（不就地修改）
 * @param api 加密通道（省略时取 preload 暴露的 window.yolen；无明文凭据时不触碰 window）
 * @returns 替换后的数据、加密字段数、告警与拒绝原因
 */
export async function encryptImportCredentials(
  data: Record<string, unknown>,
  api?: EncryptionApi
): Promise<EncryptedImportData> {
  const slots = collectPlaintexts(data);
  if (slots.length === 0) return { data, encrypted: 0, warnings: [] };
  const channel = api ?? window.yolen;

  let available: boolean;
  try {
    available = await channel.isEncryptionAvailable();
  } catch {
    available = false;
  }
  if (!available) {
    // 与 EncryptionWarning 同语义：明文落盘必须显式告知，导入链路选择更严格的「拒绝」
    const warning = '当前系统安全存储不可用，密码将以明文保存在本地，请谨慎使用';
    return {
      data,
      encrypted: 0,
      warnings: [warning],
      error: `${warning}；已拒绝导入含明文凭据的配置（未写入任何数据）`
    };
  }

  let ciphers: string[];
  try {
    ciphers = await Promise.all(slots.map((slot) => channel.encryptSecret(slot.value)));
  } catch {
    return {
      data,
      encrypted: 0,
      warnings: [],
      error: '凭据加密失败，已拒绝导入（不会以明文保存任何配置）'
    };
  }
  // 主进程在不可用/超长时会原样返回明文，必须按返回值判定而不是只看 available
  if (ciphers.some((cipher) => typeof cipher !== 'string' || !cipher.startsWith(ENC_PREFIX))) {
    return {
      data,
      encrypted: 0,
      warnings: [],
      error: '系统安全存储未返回密文，已拒绝导入（不会以明文保存任何配置）'
    };
  }

  let next = data;
  slots.forEach((slot, index) => {
    next = setAtPath(next, slot.path, ciphers[index]) as Record<string, unknown>;
  });
  return { data: next, encrypted: slots.length, warnings: [] };
}
