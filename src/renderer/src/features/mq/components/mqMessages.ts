import type { MqMessage } from '@shared/types';

/**
 * 职责：MQ 展示消息的目的地绑定与按引用删除。
 * 约束：回显消息没有 broker 侧 id，只能靠 echo 标记与删除入口隔离。
 */

/** 展示消息：echo 表示本地发送回显，不是从 broker 拉取的实体消息 */
export interface MqDisplayMessage extends MqMessage {
  echo?: boolean;
}

/** 消息批次与其来源目的地复合键绑定 */
export interface MqMessageBatch {
  key: string;
  items: MqDisplayMessage[];
}

/**
 * 取当前目的地可见的消息：批次键与选中键不一致时返回空，旧目的地消息不参与展示与删除。
 * @param batch 当前消息批次
 * @param selectedKey 选中的目的地复合键
 * @returns 可见消息列表（无匹配时为空数组）
 */
export function shownMessages(
  batch: MqMessageBatch,
  selectedKey: string | null
): MqDisplayMessage[] {
  return selectedKey !== null && batch.key === selectedKey ? batch.items : [];
}

/**
 * 按对象引用移除一条消息；连续删除时列表会收缩，用陈旧下标会删错行。
 * @param items 现有消息列表
 * @param target 点击行对应的消息对象
 * @returns 新列表；target 不在列表中时原样返回
 */
export function removeMessage(
  items: MqDisplayMessage[],
  target: MqDisplayMessage
): MqDisplayMessage[] {
  const index = items.indexOf(target);
  if (index < 0) return items;
  return [...items.slice(0, index), ...items.slice(index + 1)];
}
