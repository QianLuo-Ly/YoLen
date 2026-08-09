import { terminalModule } from './terminal';
import { databaseModule } from './database';
import { apiClientModule } from './api-client';
import { mqModule } from './mq';
import { k8sModule } from './k8s';
import { settingsModule } from './settings';
import type { ModuleMeta } from './types';

/**
 * 模块注册表：新增业务模块时，在 src/renderer/src/features/<module>/ 下建目录
 * 并在此登记，左侧导航与内容区自动接入，无需改动应用壳代码。
 */
export const MODULES: ModuleMeta[] = [
  terminalModule,
  databaseModule,
  apiClientModule,
  mqModule,
  k8sModule,
  settingsModule
];

export type { ModuleMeta } from './types';
