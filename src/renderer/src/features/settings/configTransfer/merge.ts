import type { ConfigConflictStrategy } from '@shared/types/config-transfer';

/**
 * 导入冲突合并（纯函数，全部 provider 共用，见 AGENTS.md §5.6 单一事实源）。
 *
 * 三种策略语义（对齐 config-transfer.ts 的 ConfigConflictStrategy）：
 * - skip：目标已存在同 id 条目时保留旧值（只导入不冲突的条目）；
 * - overwrite：同 id 覆盖旧值（id 保留，供其它引用继续指向）；
 * - duplicate：同 id 冲突时另存为新条目（新 id + 名称加「（导入）」后缀），不覆盖旧值。
 *
 * 冲突判定**一律按 id**：provider 产出的无 id 条目（如 ssh_config / Postman 导入）
 * 由 registry 侧写入时分配新 id，不会与现有条目冲突，因此按策略「新增」。
 */

/** 合并时需要的 id 生成与名称改写回调（由各模块 slice 提供，避免本文件依赖具体 store） */
export interface MergeHooks<T> {
  /** 生成新 id（duplicate 或条目无 id 时调用） */
  makeId: () => string;
  /** 取条目名称（用于加后缀） */
  getName: (item: T) => string;
  /** 改写条目名称（返回新对象，不修改入参） */
  setName: (item: T, name: string) => T;
  /** duplicate 时的名称后缀（默认「（导入）」） */
  suffix?: string;
}

/** 合并结果：toSave 为需要落盘的条目（upsert），imported/skipped 为统计 */
export interface MergeResult<T> {
  toSave: T[];
  imported: number;
  skipped: number;
}

/**
 * 列表合并（按 id 冲突判定）。
 * 入参与返回值均为新数组/新对象，不修改调用方数据。
 */
export function mergeEntries<T extends { id: string }>(
  existing: T[],
  incoming: T[],
  strategy: ConfigConflictStrategy,
  hooks: MergeHooks<T>
): MergeResult<T> {
  const suffix = hooks.suffix ?? '（导入）';
  const existingIds = new Set(existing.map((item) => item.id).filter(Boolean));
  const toSave: T[] = [];
  let skipped = 0;

  for (const item of incoming) {
    const id = typeof item.id === 'string' ? item.id : '';
    const conflict = id !== '' && existingIds.has(id);

    if (strategy === 'skip' && conflict) {
      skipped += 1;
      continue;
    }
    if (strategy === 'duplicate' && conflict) {
      // 冲突时另存为新条目：新 id + 名称后缀，便于与旧条目区分
      toSave.push({ ...hooks.setName(item, hooks.getName(item) + suffix), id: hooks.makeId() });
      continue;
    }
    // skip（不冲突）/ overwrite / duplicate（不冲突）：id 为空则分配新 id，否则原样写入
    toSave.push(id ? item : { ...item, id: hooks.makeId() });
  }

  return { toSave, imported: toSave.length, skipped };
}

/** 标量/对象合并结果 */
export interface ValueMergeResult<T> {
  /** 需要写入的值（undefined 表示不写入） */
  value?: T;
  imported: number;
  skipped: number;
}

/**
 * 标量 / 对象合并（主题、强调色、应用设置等无 id 的 slice）。
 * - skip：目标已有值时跳过；
 * - overwrite / duplicate：整体替换（标量无法「另存一份」，duplicate 等同 overwrite）。
 */
export function mergeValue<T>(
  existing: T | null | undefined,
  incoming: T,
  strategy: ConfigConflictStrategy
): ValueMergeResult<T> {
  const hasExisting = existing !== null && existing !== undefined;
  if (strategy === 'skip' && hasExisting) return { imported: 0, skipped: 1 };
  return { value: incoming, imported: 1, skipped: 0 };
}
