import { lazy } from 'react';
import type { ModuleMeta } from '@/features/types';
import type { MqConnectionConfig } from '@shared/types';
import { MqIcon } from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';
import { formatConnAddress } from '@/utils/connectionString';
import { MqBrandIcon } from '@/components/ui/brand/MqBrandIcon';
import {
  beginMqDisconnect,
  deleteConnection,
  isMqConnectedLocal,
  loadConnection,
  loadConnections,
  markMqDisconnected,
  refreshMqConnectedIds,
  replaceMqConnectedIds,
  subscribeConnections,
  subscribeMqState
} from './store';

// 重组件懒加载：收发面板与新建连接弹窗仅在用到时下载代码
const MqPanel = lazy(() => import('./components/MqPanel').then((m) => ({ default: m.MqPanel })));
const NewConnectionModal = lazy(() =>
  import('./components/NewConnectionModal').then((m) => ({ default: m.NewConnectionModal }))
);

// 从主进程拉取已建立连接（渲染层 HMR 重载后补齐状态点；正常路径由 MQ_CONNECTED_CHANGED 推送维持）
void refreshMqConnectedIds();

/** 断开连接并清除本地在线登记（断开失败也照常清理，避免残留「在线」假象） */
async function disconnectConn(id: string): Promise<void> {
  // 先登记主动断开意图：主进程的池变化广播可能早于 disconnectMq 的 reply，
  // 没这条标记时用户自己点的断开会被面板当成掉线弹错误条
  beginMqDisconnect(id);
  try {
    await window.yolen.disconnectMq(id);
  } finally {
    markMqDisconnected(id);
  }
}

/** 删除连接（先断开再移除配置） */
async function removeConn(id: string): Promise<void> {
  await disconnectConn(id);
  deleteConnection(id);
}

/**
 * 消息队列模块注册。
 * 侧栏条目为保存的连接配置（动态源）；点击条目进入消息收发面板。
 */
export const mqModule: ModuleMeta = {
  key: 'mq',
  label: '消息队列',
  description: '多消息队列客户端（RabbitMQ / Kafka / ActiveMQ / RocketMQ 消息收发）',
  icon: <MqIcon />,
  items: [],
  getDynamicItems: () =>
    loadConnections().map((c) => ({
      id: c.id,
      name: c.name,
      // 状态点反映「实际已建立」的连接池（多连接可同时在线），不再受「当前连接」单点语义限制
      status: isMqConnectedLocal(c.id) ? ('online' as const) : ('offline' as const),
      description: formatConnAddress(c.host, c.port)
    })),
  subscribeItems: (listener) => {
    const unsubConfig = subscribeConnections(listener);
    const unsubState = subscribeMqState(listener);
    // 主进程连接池推送（建立 / 断开 / 服务端掉线）→ 同步本地镜像 → subscribeMqState 触发刷新
    const unsubPush = window.yolen.onMqConnectedChanged((ids) => {
      replaceMqConnectedIds(ids);
    });
    // 订阅即重拉一次：推送只在「本模块激活时」才收得到，停在别的模块期间发生的掉线
    // 不会进镜像，切回来时状态点会是旧的（与 db / ssh 同一处理方式）
    void refreshMqConnectedIds();
    return () => {
      unsubConfig();
      unsubState();
      unsubPush();
    };
  },
  NewDialog: NewConnectionModal,
  // 侧栏连接条目图标：品牌 logo（RabbitMQ 兔子 / Kafka / ActiveMQ / RocketMQ），
  // 与数据库侧边栏一致：26px 方形展示（去掉圆形裁切）
  renderItemIcon: (item) => {
    const conn = loadConnection(item.id);
    if (conn) return <MqBrandIcon kind={conn.kind} size={26} />;
    return null;
  },
  // 选中连接实例 → 渲染消息收发面板
  renderItem: (item) => {
    if (!item) return null;
    const conn = loadConnection(item.id);
    if (!conn) return null;
    return (
      <ViewSuspense>
        <MqPanel key={conn.id} connection={conn} />
      </ViewSuspense>
    );
  },
  // 右键菜单：断开 / 删除连接
  contextMenuItems: (item) => [
    {
      label: '断开连接',
      onSelect: () => {
        void disconnectConn(item.id);
      }
    },
    {
      label: '删除连接',
      danger: true,
      onSelect: () => {
        void removeConn(item.id);
      }
    }
  ]
};

/**
 * 跨模块公共入口：已保存的 MQ 连接列表（供 settings「数据清理」等模块统计与断开使用）。
 * 其他模块如需 MQ 能力，一律走本入口，禁止直接 import 本模块内部 store。
 */
export function loadMqConnections(): MqConnectionConfig[] {
  return loadConnections();
}
