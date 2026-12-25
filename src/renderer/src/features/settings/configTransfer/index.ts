/**
 * 职责：配置导入导出的对外统一入口。
 * 分层：
 * - `merge.ts`：按 id 的冲突合并（skip / overwrite / duplicate），所有 provider 共用；
 * - `registry.ts`：存储键注册表 + 导出计划 + 导入应用（唯一写盘点）；
 * - `encryptCredentials.ts`：导入写回前的明文凭据加密钩子；
 * - `providers.ts`：各来源文本 → 待写数据（纯解析，不落盘）。
 * 用法：createExportPlan → exportAllConfig；detectProviders → provider.parse →
 *       summarizeImport（确认步骤展示）→ applyImport（用户确认后落盘）。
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
export { encryptImportCredentials } from './encryptCredentials';
