/**
 * YoLen 配置包 provider（本应用自己导出的 JSON）。
 *
 * 只校验外框（format / version / data），字段级校验交给 registry 的 slice（见 ../validate.ts）——
 * 迁移层只做搬运，字段形状的真实归属在各模块 store。
 */

import { failed, isRecord, tryParseJson, type ConfigImportProvider } from './common';

/** YoLen 导出包 provider：校验外框后把 data 原样交给 registry 应用 */
export const yolenProvider: ConfigImportProvider = {
  format: 'yolen',
  label: 'YoLen 配置',
  matches(text) {
    const parsed = tryParseJson(text);
    return (
      isRecord(parsed) &&
      parsed.format === 'yolen-config' &&
      parsed.version === 1 &&
      isRecord(parsed.data)
    );
  },
  parse(text) {
    const parsed = tryParseJson(text);
    if (!isRecord(parsed)) {
      return failed('yolen', this.label, '文件不是有效的 JSON');
    }
    if (parsed.format !== 'yolen-config') {
      return failed('yolen', this.label, '不是 YoLen 配置导出文件（缺少格式标识）');
    }
    if (parsed.version !== 1) {
      return failed('yolen', this.label, `不支持的导出版本：${String(parsed.version)}`);
    }
    if (!isRecord(parsed.data)) {
      return failed('yolen', this.label, '导出数据内容不合法');
    }
    const warnings: string[] = [];
    if (parsed.containsSecrets === true) {
      // 导出方的警告到不了导入方（可能是另一台机器/另一个人），此处必须再次提示
      warnings.push(
        '该文件包含明文凭据（API 请求 / 环境变量等敏感数据），请确认来源可信；导入后请勿外传该文件。'
      );
    }
    return {
      format: 'yolen',
      label: this.label,
      data: { ...parsed.data },
      warnings
    };
  }
};
