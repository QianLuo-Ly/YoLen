import type { MqConnectionConfig } from '@shared/types';
import { createConnectionStore, resolveSelectedConnection } from '@/utils/connectionStore';
import { createConnectionGroupStore } from '@/utils/connectionGroups';

const STORAGE_KEY = 'yolen.mq.connections';
/** 配置变更事件（侧栏刷新联动） */
export const MQ_CONNECTIONS_CHANGED = 'yolen:mq-connections-changed';
/** 连接池状态变更事件（detail = MqStateChange；侧栏状态点联动） */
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

/** 删除连接配置（连接池状态由主进程断开后推送同步） */
export function deleteConnection(id: string): void {
  store.remove(id);
}

/** 订阅连接配置变更，返回取消订阅函数 */
export function subscribeConnections(listener: () => void): () => void {
  return store.subscribeChanges(listener);
}

/**
 * 已建立连接的 id 集合（主进程连接池镜像）。
 * 多连接可同时在线：状态点不再互斥（此前用「单当前连接 id」判定，刷新后标记丢失 →
 * 全部假离线，且第二个连接建立时第一个的状态点被顶掉）。
 */
let connectedIds = new Set<string>();

/** 连接池状态变化：intentional = 用户主动断开（UI 据此不弹「连接已断开」错误条） */
export interface MqStateChange {
  id: string;
  intentional: boolean;
}

/**
 * 「用户主动断开」意图记录。
 * 必须在发起断开**之前**登记：断开是异步的，主进程的池变化广播可能先于 disconnectMq 的
 * reply 到达，此时「断开函数内部的布尔标记」还没生效就被广播消费（侧栏右键断开正是这条路径），
 * 用户自己点的断开会被当成掉线弹红条。
 */
const pendingIntentional = new Set<string>();

/** 发起断开前登记意图（面板断开按钮 / 侧栏右键断开都要先调） */
export function beginMqDisconnect(id: string): void {
  pendingIntentional.add(id);
}

function dispatchState(id: string, intentional: boolean): void {
  window.dispatchEvent(
    new CustomEvent<MqStateChange>(MQ_STATE_CHANGED, { detail: { id, intentional } })
  );
}

/** 某连接是否已建立（侧栏状态点 / 面板「已连接」判断的单一来源） */
export function isMqConnectedLocal(id: string): boolean {
  return connectedIds.has(id);
}

/** 登记连接成功（connectMq ok 后立即调用，消除推送到达前的竞态；等幂） */
export function markMqConnected(id: string): void {
  // 连上了说明上一次断开意图已失效（重连同一 id），别让它留在集合里误伤下一次掉线
  pendingIntentional.delete(id);
  if (connectedIds.has(id)) return;
  connectedIds = new Set(connectedIds).add(id);
  dispatchState(id, false);
}

/** 移除连接登记（断开 / 服务端掉线后调用；等幂） */
export function markMqDisconnected(id: string): void {
  // 先消费意图再判断集合：本地已无该 id 时也要把残留意图清掉（否则会误伤下一次掉线）
  const intentional = pendingIntentional.delete(id);
  if (!connectedIds.has(id)) return;
  const next = new Set(connectedIds);
  next.delete(id);
  connectedIds = next;
  dispatchState(id, intentional);
}

/**
 * 用主进程推送/拉取的连接池整体替换本地镜像（有差异才广播，按差异逐个派发事件）。
 * 与 db / ssh 模块同一模式，避免「本地标记」与「主进程真实状态」长期分叉。
 */
export function replaceMqConnectedIds(ids: string[]): void {
  const next = new Set(ids);
  const added: string[] = [];
  const removed: string[] = [];
  for (const id of next) {
    if (!connectedIds.has(id)) added.push(id);
  }
  for (const id of connectedIds) {
    if (!next.has(id)) removed.push(id);
  }
  if (added.length === 0 && removed.length === 0) return;
  connectedIds = next;
  for (const id of added) {
    pendingIntentional.delete(id);
    dispatchState(id, false);
  }
  // 掉出集合的 id：若发起过主动断开就标记 intentional，UI 据此给中性提示
  for (const id of removed) dispatchState(id, pendingIntentional.delete(id));
}

/** 启动/模块挂载时从主进程拉取已建立连接（渲染层 HMR 重载后补齐状态点） */
export async function refreshMqConnectedIds(): Promise<void> {
  try {
    replaceMqConnectedIds(await window.yolen.listMqConnected());
  } catch {
    // 拉取失败保持现状
  }
}

/** 订阅运行时连接池状态变更（listener 收到变化的连接 id 与是否主动断开），返回取消订阅函数 */
export function subscribeMqState(listener: (change: MqStateChange) => void): () => void {
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<MqStateChange>).detail;
    // createConnectionStore 的 stateEvent 与本事件同名但无 detail（旧「当前连接」语义残留）：
    // 没有结构化的 id 就无法归属，直接忽略
    if (!detail || typeof detail !== 'object') return;
    listener(detail);
  };
  window.addEventListener(MQ_STATE_CHANGED, handler);
  return () => window.removeEventListener(MQ_STATE_CHANGED, handler);
}

/** 生成新连接 id（与 db/ssh 模块一致的 createConnectionStore 实现） */
export function createConnectionId(): string {
  return store.createId('mq');
}

/* ================= 侧栏分组（连接按分组展示；未设置 groupId = 未分组） ================= */

/** 消息队列连接的分组 store（侧栏构建、右键弹窗与配置迁移共用） */
export const mqGroups = createConnectionGroupStore<MqConnectionConfig>({
  storageKey: 'yolen.mq.groups',
  changeEvent: 'yolen:mq-groups-changed',
  connections: { loadAll: loadConnections, save: saveConnection }
});
