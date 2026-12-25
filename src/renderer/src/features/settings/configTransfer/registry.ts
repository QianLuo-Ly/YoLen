/**
 * 职责：配置迁移的「单一事实源」注册表。导出与导入都只遍历这一张表：
 *       存储键归属哪个模块、读写走哪个 store、是否敏感、是否参与导出，全部在此登记。
 *       新增模块 = 新增一行，导出/导入逻辑零改动。
 * 约束：键必须与 `shared/types/settings.ts` 的 STORE_ALLOWED_KEYS /
 *       STORE_ALLOWED_KEY_PREFIXES 对齐（主进程只接受白名单内的键，写错会静默失败）。
 * 安全分层：连接类（db/mq/ssh/代理密码）是「字段级 enc: 密文」，换机器解不开但重填即可，
 *       按原样导出（secret: false）；api.* 是「整块 blob 加密」，换机器整块静默失效
 *       （解密失败被吞、表现为空列表），故受「包含凭据」开关门控（secret: true）。
 * 导入侧：外部文件的明文凭据先经 encryptCredentials.ts 加密，不可用时整次拒绝。
 */

import type {
  ConfigConflictStrategy,
  ConfigExportBundle,
  ConfigImportResult
} from '@shared/types/config-transfer';
import type { ImportPlan } from './providers';
import type {
  ApiRequestItem,
  DbConnectionConfig,
  MqConnectionConfig,
  SshConnectionConfig
} from '@shared/types';
import {
  createConnectionId as createDbConnectionId,
  dbGroups,
  loadConnections as loadDbConnections,
  saveConnection as saveDbConnection
} from '@/features/database/store';
import {
  createConnectionId as createMqConnectionId,
  loadConnections as loadMqConnections,
  mqGroups,
  saveConnection as saveMqConnection
} from '@/features/mq/store';
import {
  createSshId,
  loadSshConnections,
  saveSshConnection,
  sshGroups
} from '@/features/terminal/store';
import {
  createCollectionId,
  createRequestId,
  loadCollections,
  loadEnvironments,
  loadRequests,
  saveCollection,
  saveEnvironment,
  saveRequests,
  type ApiCollection,
  type ApiEnvironment
} from '@/features/api-client/utils/store';
import { getStoredSettings } from '@/providers/SettingsProvider';
import {
  ACCENT_STORAGE_KEY,
  THEME_STORAGE_KEY,
  getStoredAccent,
  getStoredTheme
} from '@/providers/theme';
import { persistLocal } from '@/utils/persist';
import type { ConnectionGroup, GroupController } from '@/utils/connectionGroups';
import { mergeEntries, mergeValue, type MergeHooks } from './merge';
import { encryptImportCredentials } from './encryptCredentials';
import {
  describeRejected,
  isApiCollection,
  isApiEnvironment,
  isApiRequestItem,
  isConnectionGroup,
  isDbConnectionConfig,
  isMqConnectionConfig,
  isSettingsRecord,
  isSshConnectionConfig
} from './validate';

/** 单个模块切片 */
export interface ConfigSlice {
  /** 主进程存储键（必须命中 STORE_ALLOWED_KEYS） */
  key: string;
  /** 用户可读的模块名（导入统计按此聚合） */
  label: string;
  /** 是否为整块加密的敏感数据（受「包含凭据」开关门控） */
  secret: boolean;
  /** 是否参与导出（false = 缓存/运行时/历史等非配置数据，见各行 note 说明） */
  exportable: boolean;
  /** 读取当前内存值（含未落盘的编辑态）；仅 exportable 切片提供 */
  read?: () => unknown;
  /**
   * 写回导入数据。`dryRun` 为 true 时只计算将导入/跳过的条数、不落盘（供确认步骤预览）。
   * 未提供 = 该切片不参与导入。
   *
   * `warnings`：本切片在写回过程中发现的非致命问题（如某条记录字段不合法被跳过），
   * 由 runImport 汇总后一并返回给 UI —— 静默丢数据比报错更糟。
   */
  write?: (
    value: unknown,
    strategy: ConfigConflictStrategy,
    dryRun?: boolean
  ) => { imported: number; skipped: number; warnings?: string[] };
  /** 不导出/不导入的理由（exportable=false 时必填，便于评审逐条核对） */
  note?: string;
}

/** toggle 用：合并统计 */
interface MergeCount {
  imported: number;
  skipped: number;
  warnings?: string[];
}

/**
 * 列表切片工厂：把「按 id upsert 的数组 store」收敛为统一的 read/write 形态。
 *
 * `isValid` 是必填项而非可选项：新增模块时若忘了写校验，坏数据就会直接进 store
 * （详见 validate.ts 头注释的崩溃链路），因此宁可让类型系统在该处报错。
 */
function listSlice<T extends { id: string }>(opts: {
  key: string;
  label: string;
  secret: boolean;
  read: () => T[];
  /** 逐条字段级校验（未知输入 → 类型收窄） */
  isValid: (item: unknown) => item is T;
  /** 逐条 upsert 落盘（调用方传入的 toSave 已含正确 id） */
  persist: (items: T[]) => void;
  hooks: Omit<MergeHooks<T>, 'suffix'>;
}): ConfigSlice {
  return {
    key: opts.key,
    label: opts.label,
    secret: opts.secret,
    exportable: true,
    read: () => opts.read(),
    write: (value, strategy, dryRun): MergeCount => {
      const raw = Array.isArray(value) ? value : [];
      const incoming: T[] = [];
      const rejected: unknown[] = [];
      for (const item of raw) {
        if (opts.isValid(item)) incoming.push(item);
        else rejected.push(item);
      }
      const warnings: string[] = [];
      if (rejected.length > 0) {
        const sample = rejected.slice(0, 3).map(describeRejected).join('、');
        warnings.push(
          `「${opts.label}」中有 ${rejected.length} 条记录字段不合法，已跳过（${sample}${
            rejected.length > 3 ? ' 等' : ''
          }）`
        );
      }
      const merged = mergeEntries(opts.read(), incoming, strategy, opts.hooks);
      if (!dryRun && merged.toSave.length > 0) opts.persist(merged.toSave);
      return {
        imported: merged.imported,
        skipped: merged.skipped + rejected.length,
        warnings
      };
    }
  };
}

/** 标量/对象切片工厂（无 id，冲突按「是否已存在」判定） */
function valueSlice<T>(opts: {
  key: string;
  label: string;
  secret: boolean;
  read: () => T;
  /** 目标是否已有存储值（用于 skip 判定；避免把「默认值」误判为已存在） */
  hasStored: () => boolean;
  /** 字段级校验：不合法时整块跳过，不能用错误形状覆盖掉可用配置 */
  isValid: (value: unknown) => value is T;
  persist: (value: T) => void;
}): ConfigSlice {
  return {
    key: opts.key,
    label: opts.label,
    secret: opts.secret,
    exportable: true,
    read: () => opts.read(),
    write: (value, strategy, dryRun): MergeCount => {
      if (value === undefined) return { imported: 0, skipped: 0 };
      if (!opts.isValid(value)) {
        return {
          imported: 0,
          skipped: 1,
          warnings: [`「${opts.label}」的数据格式不合法，已跳过（保留本机现值）`]
        };
      }
      const existing = opts.hasStored() ? opts.read() : null;
      const merged = mergeValue(existing, value, strategy);
      if (!dryRun && merged.value !== undefined) opts.persist(merged.value);
      return { imported: merged.imported, skipped: merged.skipped };
    }
  };
}

/** 读取 localStorage 原始值存在性（try/catch：隐私模式 / node 环境不可用） */
function hasLocal(key: string): boolean {
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

/** 生成新的环境 id（与环境 store 内 `env_${uuid}` 约定一致） */
function makeEnvId(): string {
  return `env_${crypto.randomUUID()}`;
}

/**
 * 连接分组切片：只有 id/name，必须与所属连接一起迁移——
 * 少了它，导入到新机器的连接会因 groupId 指向不存在的分组而全部落进「未分组」。
 */
function groupSlice(key: string, label: string, groups: GroupController): ConfigSlice {
  return listSlice<ConnectionGroup>({
    key,
    label,
    secret: false,
    read: () => groups.loadAll(),
    isValid: isConnectionGroup,
    persist: (items) => items.forEach((group) => groups.save(group)),
    hooks: {
      makeId: () => groups.createId(),
      getName: (group) => group.name,
      setName: (group, name) => ({ ...group, name })
    }
  });
}

/**
 * 全部已知存储键的登记表（覆盖 STORE_ALLOWED_KEYS）。
 * 顺序即导出文件内 data 的键顺序，便于人工核对。
 */
export const CONFIG_SLICES: ConfigSlice[] = [
  listSlice<DbConnectionConfig>({
    key: 'db.connections',
    label: '数据库连接',
    secret: false,
    read: loadDbConnections,
    isValid: isDbConnectionConfig,
    // createConnectionStore 未暴露批量写：逐条 upsert（导入为一次性动作，条目量级小）
    persist: (items) => items.forEach((item) => saveDbConnection(item)),
    hooks: {
      makeId: createDbConnectionId,
      getName: (item) => item.name,
      setName: (item, name) => ({ ...item, name })
    }
  }),
  groupSlice('db.groups', '数据库分组', dbGroups),
  {
    key: 'db.treeCache',
    label: '数据库树缓存',
    secret: false,
    exportable: false,
    // 库/表结构缓存：连库后自动重建，且带 24h TTL，迁移无意义
    note: '缓存数据，连接后自动重建'
  },
  {
    key: 'db.sqlHistory',
    label: 'SQL 执行历史',
    secret: false,
    exportable: false,
    // 执行历史是运行痕迹而非配置，且语句可能含敏感数据，不随配置迁移
    note: '运行历史，非配置数据'
  },
  listSlice<MqConnectionConfig>({
    key: 'mq.connections',
    label: '消息队列连接',
    secret: false,
    read: loadMqConnections,
    isValid: isMqConnectionConfig,
    persist: (items) => items.forEach((item) => saveMqConnection(item)),
    hooks: {
      makeId: createMqConnectionId,
      getName: (item) => item.name,
      setName: (item, name) => ({ ...item, name })
    }
  }),
  groupSlice('mq.groups', '消息队列分组', mqGroups),
  listSlice<SshConnectionConfig>({
    key: 'ssh.connections',
    label: 'SSH 连接',
    secret: false,
    read: loadSshConnections,
    isValid: isSshConnectionConfig,
    persist: (items) => items.forEach((item) => saveSshConnection(item)),
    hooks: {
      makeId: createSshId,
      getName: (item) => item.name,
      setName: (item, name) => ({ ...item, name })
    }
  }),
  groupSlice('ssh.groups', 'SSH 分组', sshGroups),
  {
    key: 'ssh.knownHosts',
    label: 'SSH 主机指纹',
    secret: false,
    exportable: false,
    // 由主进程维护，渲染层无读写接口；且导入他机指纹等于信任外来主机公钥（安全风险）
    note: '主进程维护，导入他机指纹存在安全风险'
  },
  listSlice<ApiRequestItem>({
    key: 'api.requests',
    label: 'API 请求',
    secret: true,
    read: loadRequests,
    isValid: isApiRequestItem,
    // saveRequests 为批量 upsert（一次读改写，避免逐条加密写盘放大）
    persist: (items) => saveRequests(items),
    hooks: {
      makeId: createRequestId,
      getName: (item) => item.name,
      setName: (item, name) => ({ ...item, name })
    }
  }),
  {
    key: 'api.history',
    label: 'API 请求历史',
    secret: true,
    exportable: false,
    // 请求历史是运行痕迹而非配置；密文换机器后本就不可读，迁移无意义
    note: '运行历史，非配置数据'
  },
  listSlice<ApiEnvironment>({
    key: 'api.environments',
    label: 'API 环境变量',
    secret: true,
    read: loadEnvironments,
    isValid: isApiEnvironment,
    persist: (items) => items.forEach((item) => saveEnvironment(item)),
    hooks: {
      makeId: makeEnvId,
      getName: (item) => item.name,
      setName: (item, name) => ({ ...item, name })
    }
  }),
  listSlice<ApiCollection>({
    key: 'api.collections',
    label: 'API 集合',
    secret: true,
    read: loadCollections,
    isValid: isApiCollection,
    persist: (items) => items.forEach((item) => saveCollection(item)),
    hooks: {
      makeId: createCollectionId,
      getName: (item) => item.name,
      setName: (item, name) => ({ ...item, name })
    }
  }),
  {
    key: 'api.env',
    label: 'API 环境变量（旧版）',
    secret: true,
    exportable: false,
    // 旧版单环境数据：读取时已自动迁移进 api.environments，无需单独迁移
    note: '旧版数据，已随 api.environments 迁移'
  },
  {
    key: 'api.activeEnv',
    label: 'API 当前环境',
    secret: true,
    exportable: false,
    // 仅指向某个环境 id 的指针；随环境导入后由用户重选，单独迁移易造成悬空引用
    note: '环境指针，导入后重新选择'
  },
  {
    key: 'api.reqPanelHeight',
    label: 'API 请求区高度',
    secret: false,
    exportable: false,
    // 纯界面布局偏好，换机用默认高度即可，迁移价值低
    note: '界面布局偏好，非配置数据'
  },
  valueSlice<Record<string, unknown>>({
    key: 'settings',
    label: '应用设置',
    secret: false,
    read: () => getStoredSettings(),
    isValid: isSettingsRecord,
    hasStored: () => Object.keys(getStoredSettings()).length > 0,
    // 键名与 providers/SettingsProvider.tsx 的 SETTINGS_STORAGE_KEY 一致（该常量未导出，此处按字面引用）
    persist: (value) => persistLocal('yolen.settings', JSON.stringify(value))
  }),
  valueSlice<string>({
    key: 'theme',
    label: '主题',
    secret: false,
    read: getStoredTheme,
    isValid: (value): value is string => typeof value === 'string',
    hasStored: () => hasLocal(THEME_STORAGE_KEY),
    persist: (value) => persistLocal(THEME_STORAGE_KEY, value)
  }),
  valueSlice<string>({
    key: 'accent',
    label: '强调色',
    secret: false,
    read: getStoredAccent,
    isValid: (value): value is string => typeof value === 'string',
    hasStored: () => hasLocal(ACCENT_STORAGE_KEY),
    persist: (value) => persistLocal(ACCENT_STORAGE_KEY, value)
  }),
  {
    key: 'sidebarWidth',
    label: '侧栏宽度',
    secret: false,
    exportable: false,
    // 无全局读写入口（仅 App 组件内联管理，且含 240→300 的历史升级逻辑），迁移价值低
    note: '无独立读写入口，迁移价值低'
  },
  {
    key: 'lastUpdateCheckAt',
    label: '更新检查时间',
    secret: false,
    exportable: false,
    // 本机运行时间戳，非配置，迁移会造成语义错误
    note: '运行时状态，非配置数据'
  }
];

/** key → slice（导入时按 key 定位） */
export const SLICE_BY_KEY: ReadonlyMap<string, ConfigSlice> = new Map(
  CONFIG_SLICES.map((slice) => [slice.key, slice])
);

/** 导出计划：bundle + 因未勾选「包含凭据」而被跳过的敏感模块名 */
export interface ExportPlan {
  bundle: ConfigExportBundle;
  /** 被「包含凭据」开关拦下的敏感模块标签（供 UI 明确告知用户，而非静默丢弃） */
  skippedSecretLabels: string[];
}

/**
 * 构建导出包（纯读取，不落盘）。
 * @param includeSecrets 是否包含凭据（勾选后才会导出 api.* 整块密文对应的**明文**数据）
 * @param appVersion 当前应用版本（写入包内，供兼容排查）
 */
export function createExportPlan(includeSecrets: boolean, appVersion: string): ExportPlan {
  const data: Record<string, unknown> = {};
  const skippedSecretLabels: string[] = [];
  for (const slice of CONFIG_SLICES) {
    if (!slice.exportable || !slice.read) continue;
    if (slice.secret && !includeSecrets) {
      skippedSecretLabels.push(slice.label);
      continue;
    }
    data[slice.key] = slice.read();
  }
  return {
    bundle: {
      format: 'yolen-config',
      version: 1,
      exportedAt: Date.now(),
      appVersion,
      // 这里只是「预计含凭据」的初值；落盘前主进程会按实际内容重新判定并覆盖（见 handlers/config.ts）
      containsSecrets: includeSecrets || undefined,
      data
    },
    skippedSecretLabels
  };
}

/**
 * 按注册表把解析产物写入各模块 store（所有 provider 共用，冲突策略只在这一处生效）。
 *
 * @param dryRun 为 true 时只统计条数、不落盘——供 UI「确认导入」前的预览调用。
 */
export function runImport(
  plan: ImportPlan,
  strategy: ConfigConflictStrategy,
  dryRun: boolean
): ConfigImportResult {
  if (plan.error) {
    return { ok: false, error: plan.error, imported: {}, skipped: 0, warnings: [...plan.warnings] };
  }
  const imported: Record<string, number> = {};
  let skipped = 0;
  const warnings = [...plan.warnings];
  let known = 0;
  let recognized = 0;

  for (const [key, value] of Object.entries(plan.data)) {
    const slice = SLICE_BY_KEY.get(key);
    if (!slice) {
      warnings.push(`未识别的配置项「${key}」已忽略`);
      continue;
    }
    if (!slice.exportable || !slice.write) {
      warnings.push(`配置项「${slice.label}」不参与导入，已忽略`);
      continue;
    }
    known += 1;
    const result = slice.write(value, strategy, dryRun);
    if (result.warnings && result.warnings.length > 0) warnings.push(...result.warnings);
    if (result.imported > 0 || result.skipped > 0) recognized += 1;
    if (result.imported > 0) {
      imported[slice.label] = (imported[slice.label] ?? 0) + result.imported;
    }
    skipped += result.skipped;
  }

  if (known === 0 && !plan.error) {
    warnings.push('文件中没有可导入的配置');
  }
  if (!dryRun && Object.keys(imported).length === 0 && skipped === 0 && recognized === 0) {
    warnings.push('没有新增任何配置（目标已存在时可选「覆盖」或「另存一份」）');
  }

  return {
    ok: true,
    format: plan.format,
    imported,
    skipped,
    warnings
  };
}

/** 预览：只统计不落盘（供导入确认步骤展示「将导入多少条」） */
export function summarizeImport(
  plan: ImportPlan,
  strategy: ConfigConflictStrategy
): ConfigImportResult {
  return runImport(plan, strategy, true);
}

/**
 * 应用导入：写回各模块 store（危险操作，调用方需先经用户确认）。
 * 连接/代理凭据在写回前统一加密：外部文件里的明文密码不能经 persist 直接落盘；
 * 安全存储不可用或加密失败时整次拒绝，不产生任何写盘副作用。
 * @param plan 导入计划（不修改其内容）
 * @param strategy 冲突策略
 * @returns 导入统计；凭据加密不可用时 ok:false
 */
export async function applyImport(
  plan: ImportPlan,
  strategy: ConfigConflictStrategy
): Promise<ConfigImportResult> {
  if (plan.error) return runImport(plan, strategy, false);
  const prepared = await encryptImportCredentials(plan.data);
  if (prepared.error) {
    return {
      ok: false,
      error: prepared.error,
      imported: {},
      skipped: 0,
      warnings: [...plan.warnings, ...prepared.warnings]
    };
  }
  return runImport({ ...plan, data: prepared.data }, strategy, false);
}
