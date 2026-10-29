import { lazy } from 'react';
import type { ModuleMeta } from '@/features/types';
import type { MqConnectionConfig } from '@shared/types';
import { MqIcon } from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';
import { formatConnAddress } from '@/utils/connectionString';
import { MqBrandIcon } from '@/components/ui/brand/MqBrandIcon';
import {
  deleteConnection,
  getCurrentConnectionId,
  loadConnection,
  loadConnections,
  setCurrentConnectionId,
  subscribeConnections,
  subscribeMqState
} from './store';

// 重组件懒加载：收发面板与新建连接弹窗仅在用到时下载代码
const MqPanel = lazy(() => import('./components/MqPanel').then((m) => ({ default: m.MqPanel })));
const NewConnectionModal = lazy(() =>
  import('./components/NewConnectionModal').then((m) => ({ default: m.NewConnectionModal }))
);

/** 断开连接并清除当前连接标记（断开失败也照常清理本地标记，避免残留「在线」假象） */
async function disconnectConn(id: string): Promise<void> {
  try {
    await window.yolen.disconnectMq(id);
  } finally {
    if (getCurrentConnectionId() === id) setCurrentConnectionId(null);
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
      status: c.id === getCurrentConnectionId() ? ('online' as const) : ('offline' as const),
      description: formatConnAddress(c.host, c.port)
    })),
  subscribeItems: (listener) => {
    const unsubConfig = subscribeConnections(listener);
    const unsubState = subscribeMqState(listener);
    return () => {
      unsubConfig();
      unsubState();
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
