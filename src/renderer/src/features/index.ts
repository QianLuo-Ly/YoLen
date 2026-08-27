import { terminalModule } from './terminal';
import { databaseModule } from './database';
import { apiClientModule } from './api-client';
import { mqModule } from './mq';
import { settingsModule } from './settings';
import type { ModuleMeta } from './types';

/**
 * 模块注册表：新增业务模块时，在 src/renderer/src/features/<module>/ 下建目录
 * 并在此登记，左侧导航与内容区自动接入，无需改动应用壳代码。
 *
 * 注意：K8s 模块已从界面隐藏（1.0 收口，使用率低），代码完整保留在 features/k8s/，
 * 需要恢复时重新登记 k8sModule 即可（主进程 IPC / 驱动 / preload 均未动）。
 */
export const MODULES: ModuleMeta[] = [
  terminalModule,
  databaseModule,
  apiClientModule,
  mqModule,
  settingsModule
];

export type { ModuleMeta } from './types';
