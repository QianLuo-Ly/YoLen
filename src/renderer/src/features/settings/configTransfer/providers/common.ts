/**
 * 导入 provider 的公共契约与小工具（各 provider 共用，纯函数）。
 *
 * `ImportPlan` 是「解析产物」的唯一形状：provider 只负责「文本 → 待写数据」，
 * 冲突合并与落盘统一由 registry 的 applyImport 完成（避免每个 provider 各写一份合并逻辑）。
 * 纯函数约束：不抛异常（非法输入返回 error plan）、不读写 localStorage / store，便于 node 环境直接单测。
 */

import type { ConfigImportFormat } from '@shared/types';

/** 一次导入的解析产物（纯数据，未落盘） */
export interface ImportPlan {
  format: ConfigImportFormat;
  /** 来源显示名 */
  label: string;
  /** 主进程存储键 → 该模块的待写数据（形状与 registry slice 一致） */
  data: Record<string, unknown>;
  /** 非致命问题（需在 UI 展示；解析失败时也可携带上下文） */
  warnings: string[];
  /** 解析失败原因（存在即视为失败） */
  error?: string;
}

export interface ConfigImportProvider {
  format: ConfigImportFormat;
  label: string;
  /** 严格格式识别：不确定时返回 false，交由用户显式选择 */
  matches(text: string): boolean;
  /** 纯解析：文本 → ImportPlan（不落盘、不抛异常） */
  parse(text: string): ImportPlan;
}

/* ===================== 通用工具 ===================== */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 安全 JSON 解析（失败返回 null） */
export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function failed(format: ConfigImportFormat, label: string, error: string): ImportPlan {
  return { format, label, data: {}, warnings: [], error };
}
