/**
 * 导入 provider 注册表：检测顺序即 CONFIG_IMPORT_PROVIDERS 的顺序（yolen → postman → ssh_config）。
 *
 * 单个 provider 分文件存放：三种格式的解析器互不相干（也永远不会一起改），
 * 合在一个 500 多行的文件里只会让「改 Postman 映射」时误碰 ssh_config 的分词逻辑。
 */

import type { ConfigImportFormat } from '@shared/types';
import { postmanProvider } from './postman';
import { sshConfigProvider } from './sshConfig';
import { yolenProvider } from './yolen';
import type { ConfigImportProvider } from './common';

export type { ConfigImportProvider, ImportPlan } from './common';
export { postmanProvider, sshConfigProvider, yolenProvider };

/** 全部导入 provider（注册表；检测时按此顺序尝试） */
export const CONFIG_IMPORT_PROVIDERS: ConfigImportProvider[] = [
  yolenProvider,
  postmanProvider,
  sshConfigProvider
];

/** 返回匹配给定文本的全部 provider（空数组 = 无法识别，交由用户显式选择） */
export function detectProviders(text: string): ConfigImportProvider[] {
  return CONFIG_IMPORT_PROVIDERS.filter((provider) => {
    try {
      return provider.matches(text);
    } catch {
      // matches 不应抛异常；防御性兜底，避免单个 provider 异常阻断整体识别
      return false;
    }
  });
}

/** 按 format 取 provider（未找到回退第一个） */
export function providerOf(format: ConfigImportFormat): ConfigImportProvider {
  return CONFIG_IMPORT_PROVIDERS.find((provider) => provider.format === format) ?? yolenProvider;
}
