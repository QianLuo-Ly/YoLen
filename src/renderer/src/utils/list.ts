/** 列表 upsert：存在同 id 则替换，否则追加；返回新数组（不修改入参） */
export function upsertItem<T extends { id: string }>(list: T[], item: T): T[] {
  const index = list.findIndex((c) => c.id === item.id);
  if (index >= 0) {
    const next = list.slice();
    next[index] = item;
    return next;
  }
  return [...list, item];
}
