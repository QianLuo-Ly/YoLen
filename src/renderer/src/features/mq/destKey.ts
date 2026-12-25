import type { MqDestination } from '@shared/types';

/**
 * 职责：目的地复合键与发送目标类型解析（MqPanel / MqDestList / MqSendForm 共用）。
 * 约束：队列与交换机允许同名，只用 name 无法唯一标识目的地，跨组件一律用 `type:name`。
 */

/** 目的地类型（队列 / 主题 / 交换机） */
export type MqDestType = MqDestination['type'];

const DEST_TYPES = new Set<string>(['queue', 'topic', 'exchange']);

/**
 * 目的地复合键 `${type}:${name}`；名称可含冒号，解析时以第一个冒号分段。
 * @param dest 含类型与名称的目的地
 * @returns 复合键字符串
 */
export function destKey(dest: { type: string; name: string }): string {
  return `${dest.type}:${dest.name}`;
}

/**
 * 解析复合键；类型不在白名单或缺少名称时视为非法键。
 * @param key 复合键（可为 null）
 * @returns 类型与名称；非法键返回 null
 */
export function parseDestKey(key: string | null): { type: MqDestType; name: string } | null {
  if (!key) return null;
  const sep = key.indexOf(':');
  if (sep <= 0) return null;
  const type = key.slice(0, sep);
  const name = key.slice(sep + 1);
  if (!name || !DEST_TYPES.has(type)) return null;
  return { type: type as MqDestType, name };
}

/**
 * 解析发送目标类型：复合键 → 当前选中目的地 → 唯一同名目的地 → `amq.` 内置交换机。
 * 同名歧义（如同时存在队列与交换机）返回 undefined，由主进程按默认队列处理，绝不按 name 猜类型。
 * @param destinations 已加载的目的地列表
 * @param target 发送目标（复合键或手工输入的名字）
 * @param selectedKey 当前选中的目的地复合键
 * @returns 目的地类型；无法确定时为 undefined
 */
export function resolveDestType(
  destinations: MqDestination[],
  target: string,
  selectedKey: string | null
): MqDestType | undefined {
  const byKey = parseDestKey(target);
  if (byKey) return byKey.type;
  const selected = parseDestKey(selectedKey);
  if (selected && selected.name === target) return selected.type;
  const sameName = destinations.filter((d) => d.name === target);
  if (sameName.length === 1) return sameName[0].type;
  // 内置交换机未必出现在管理 API 列表里，前缀是 RabbitMQ 的保留约定
  if (target.startsWith('amq.')) return 'exchange';
  return undefined;
}
