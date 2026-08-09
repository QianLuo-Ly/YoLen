import type { MqConnectionConfig } from '@shared/types';
import { createConnectionStore, resolveSelectedConnection } from '@/utils/connectionStore';

const STORAGE_KEY = 'yolen.mq.connections';
/** 配置变更事件（侧栏刷新联动） */
export const MQ_CONNECTIONS_CHANGED = 'yolen:mq-connections-changed';
/** 当前连接 id 变更事件（状态点联动） */
export const MQ_STATE_CHANGED = 'yolen:mq-state-changed';

const store = createConnectionStore<MqConnectionConfig>({
  storageKey: STORAGE_KEY,
  changeEvent: MQ_CONNECTIONS_CHANGED,
  stateEvent: MQ_STATE_CHANGED
});

/** 读取全部已保存连接 */
export function loadConnections(): MqConnectionConfig[] {
  return store.loadAll();
}

/** 按 id 读取连接配置 */
export function loadConnection(id: string): MqConnectionConfig | undefined {
  return store.loadById(id);
}

/** 从侧栏选中条目解析所属连接（连接节点自身，或 queue 节点第二段 connId） */
export function resolveSelectedConn(selectedId: string | null): MqConnectionConfig | undefined {
  return resolveSelectedConnection(selectedId, store.loadById);
}

/** 新增或更新连接配置（upsert） */
export function saveConnection(config: MqConnectionConfig): void {
  store.save(config);
}

/** 删除连接配置；若为当前连接则清除运行状态 */
export function deleteConnection(id: string): void {
  store.remove(id);
}

/** 当前连接 id */
export function getCurrentConnectionId(): string | null {
  return store.getCurrentId();
}

/** 设置当前连接（连接建立/切换时调用） */
export function setCurrentConnectionId(id: string | null): void {
  store.setCurrentId(id);
}

/** 订阅连接配置变更，返回取消订阅函数 */
export function subscribeConnections(listener: () => void): () => void {
  return store.subscribeChanges(listener);
}

/** 订阅运行时连接状态变更（连接建立/断开），返回取消订阅函数 */
export function subscribeMqState(listener: () => void): () => void {
  return store.subscribeState(listener);
}

/** 生成新连接 id（与 db/ssh 模块一致的 createConnectionStore 实现） */
export function createConnectionId(): string {
  return store.createId('mq');
}
