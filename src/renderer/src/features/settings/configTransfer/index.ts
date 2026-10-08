/**
 * 配置导入导出（迁移）——对外统一入口。
 *
 * 分三层，职责清晰：
 * - `merge.ts`：按 id 的冲突合并（skip / overwrite / duplicate），所有 provider 共用；
 * - `registry.ts`：存储键注册表 + 导出计划 + 导入应用（唯一写盘点）；
 * - `providers.ts`：各来源文本 → 待写数据（纯解析，不落盘）。
 *
 * 典型用法：
 * ```ts
 * const { bundle, skippedSecretLabels } = createExportPlan(includeSecrets, appVersion);
 * const res = await window.yolen.exportAllConfig(bundle);
 *
 * const provider = detectProviders(text)[0] ?? providerOf('yolen');
 * const plan = provider.parse(text);
 * const preview = summarizeImport(plan, strategy);   // 确认步骤展示
 * const result = applyImport(plan, strategy);         // 用户确认后落盘
 * ```
 */

export type { ImportPlan, ConfigImportProvider } from './providers';
export {
  CONFIG_IMPORT_PROVIDERS,
  detectProviders,
  postmanProvider,
  providerOf,
  sshConfigProvider,
  yolenProvider
} from './providers';
export type { ConfigSlice, ExportPlan } from './registry';
export {
  CONFIG_SLICES,
  SLICE_BY_KEY,
  applyImport,
  createExportPlan,
  runImport,
  summarizeImport
} from './registry';
