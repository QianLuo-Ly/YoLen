import { dialog, type BrowserWindow } from 'electron';
import { readFile, rename, stat, unlink, writeFile } from 'fs/promises';
import { basename } from 'path';
import type { ConfigExportBundle, ConfigExportResult } from '@shared/types';
import { messageOf } from '@shared/utils';
import {
  MAX_IMPORT_FILE_BYTES,
  collectPlaintextSecretPaths,
  exportFileName,
  validateExportBundle
} from './configValidate';

/**
 * 配置迁移的文件层：导出（写文件）/ 导入（读文件）。
 *
 * 职责边界刻意收窄——主进程只做「弹对话框 + 读写文件 + 校验外框」，不含任何模块知识：
 * 哪些键属于数据库模块、如何合并冲突、如何把 Postman 集合翻译成本应用的请求，
 * 全部由渲染层的 provider 完成。理由：配置的真实归属与「当前生效值」在渲染层各 store 里
 * （主进程 store 只是落盘副本，渲染层还持有未防抖落盘的编辑中状态），
 * 主进程若也维护一份模块清单，就会与 features 目录形成第二份真相（AGENTS.md §1）。
 */

/** 导入时可选择的文件类型（导出包与 Postman 导出均为 JSON；ssh_config 为纯文本） */
const IMPORT_FILTERS = [
  { name: '配置文件', extensions: ['json', 'txt', 'conf', 'config'] },
  { name: '全部文件', extensions: ['*'] }
];

/** 导出保存对话框的默认文件名（带时间戳，避免多次导出互相覆盖） */
function defaultExportName(): string {
  return exportFileName(new Date());
}

/**
 * 原子写文件：先写临时文件再 rename 替换。
 * 直接 writeFile 到目标路径时，若进程在写入中途退出（更新/崩溃），用户拿到的会是一个
 * 被截断的 JSON——对「刚导出的 388 个连接」来说等于静默丢配置（store.ts 同款处理）。
 */
async function writeFileAtomic(target: string, content: string): Promise<void> {
  const tmp = `${target}.tmp-${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(tmp, content, 'utf-8');
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/**
 * 导出配置为单个 JSON 文件（弹保存对话框）。
 *
 * 取消对话框返回 `{ ok: true }` 且不带 `path`——用户主动取消不是错误，
 * 以 `path` 是否存在区分「已保存」与「已取消」。
 */
export async function exportConfigBundle(
  window: BrowserWindow | null,
  bundle: unknown
): Promise<ConfigExportResult> {
  const invalid = validateExportBundle(bundle);
  if (invalid) return { ok: false, error: invalid };

  const data = bundle as ConfigExportBundle;
  const entries = Object.keys(data.data).length;

  // 明文凭据巡检：不阻断导出（环境变量里名为 password 的字段可能只是模板引用），
  // 但必须让用户知道「这个文件不宜外传」，否则「导出即泄漏」会在无人察觉时发生
  const plaintext = collectPlaintextSecretPaths(data.data);
  const warnings =
    plaintext.length > 0
      ? [
          `检测到 ${plaintext.length} 处疑似明文凭据（${plaintext.slice(0, 5).join('、')}${
            plaintext.length > 5 ? ' 等' : ''
          }），已按原样导出。请确认文件存放位置安全，不要直接外传。`
        ]
      : [];

  // `containsSecrets` 以**文件实际内容**为准，而不是渲染层的勾选状态：勾了「包含凭据」
  // 但 api.* 是空列表时不该误报；而**没勾**的时候也可能带出明文——settings 里的代理密码
  // 不受 api.* 门控，是真正需要提示的泄漏。因此取并集：宁可多提示，不可漏提示。
  // 这个标记随文件走，导入方（可能是另一台机器/另一个人）只能靠它决定是否告警。
  const normalized: ConfigExportBundle = {
    ...data,
    containsSecrets: plaintext.length > 0 || data.containsSecrets === true ? true : undefined
  };

  let target: string | undefined;
  try {
    const result = window
      ? await dialog.showSaveDialog(window, {
          title: '导出配置',
          defaultPath: defaultExportName(),
          filters: [{ name: 'Yolen 配置', extensions: ['json'] }]
        })
      : await dialog.showSaveDialog({
          title: '导出配置',
          defaultPath: defaultExportName(),
          filters: [{ name: 'Yolen 配置', extensions: ['json'] }]
        });
    if (result.canceled || !result.filePath) return { ok: true, entries, warnings };
    target = result.filePath;
  } catch (error) {
    return { ok: false, error: `打开保存对话框失败：${messageOf(error)}` };
  }

  try {
    const content = JSON.stringify(normalized, null, 2);
    await writeFileAtomic(target, content);
    return { ok: true, path: target, entries, warnings };
  } catch (error) {
    return { ok: false, error: `写入配置文件失败：${messageOf(error)}` };
  }
}

/**
 * 选择并读取配置文件内容（导入用；格式识别与写入由渲染层完成）。
 *
 * 返回文本而不是解析结果：Postman / ssh_config / 本应用三种来源的解析器都在渲染层，
 * 主进程只负责「把用户选的文件读出来」，格式判断只有一处（provider 注册表）。
 * 取消选择返回 `{ ok: true }` 且不带 `text`。
 */
export async function pickConfigFileText(
  window: BrowserWindow | null
): Promise<{ ok: boolean; name?: string; text?: string; error?: string }> {
  let filePath: string | undefined;
  try {
    const options = {
      title: '导入配置',
      properties: ['openFile' as const],
      filters: IMPORT_FILTERS
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return { ok: true };
    [filePath] = result.filePaths;
  } catch (error) {
    return { ok: false, error: `打开文件对话框失败：${messageOf(error)}` };
  }
  if (!filePath) return { ok: true };

  try {
    // 先看大小再读内容：readFile 会把整个文件读进内存，超大文件必须在读取前拒绝
    const info = await stat(filePath);
    if (!info.isFile()) return { ok: false, error: '所选路径不是文件' };
    if (info.size > MAX_IMPORT_FILE_BYTES) {
      return {
        ok: false,
        error: `文件过大（${Math.round(info.size / 1024)}KB），配置文件不应超过 ${
          MAX_IMPORT_FILE_BYTES / 1024
        }KB`
      };
    }
    const text = await readFile(filePath, 'utf-8');
    return { ok: true, name: basename(filePath), text };
  } catch (error) {
    return { ok: false, error: `读取文件失败：${messageOf(error)}` };
  }
}
