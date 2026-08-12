import { lazy, Suspense } from 'react';
import type { ModuleMeta } from '../types';
import type { SshConnectionConfig } from '@shared/types';
import { TerminalIcon } from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';
import { formatConnAddress } from '@/utils/connectionString';
import {
  deleteSshConnection,
  getCurrentSshId,
  loadSshConnection,
  loadSshConnections as loadSshConnectionsFromStore,
  setCurrentSshId,
  subscribeSshConnections,
  subscribeSshState
} from './store';

// 重组件懒加载：会话视图（含 xterm）与新建/编辑弹窗仅在用到时下载代码
const SshSessionView = lazy(() =>
  import('./components/SshSessionView').then((m) => ({ default: m.SshSessionView }))
);
const NewSshConnectionModal = lazy(() =>
  import('./components/NewSshConnectionModal').then((m) => ({ default: m.NewSshConnectionModal }))
);

/**
 * 终端模块注册。
 * 侧栏条目为保存的 SSH 连接（动态源）；点击条目进入会话视图（终端 + SFTP）。
 * 本地终端（node-pty）规划中。
 */
export const terminalModule: ModuleMeta = {
  key: 'terminal',
  label: '终端',
  description: 'SSH 远程终端（xterm.js + ssh2，支持 SFTP 文件传输）',
  icon: <TerminalIcon />,
  items: [],
  getDynamicItems: () => {
    const currentId = getCurrentSshId();
    return loadSshConnectionsFromStore().map((c) => ({
      id: c.id,
      name: c.name,
      status: c.id === currentId ? ('online' as const) : ('offline' as const),
      subtitle: formatConnAddress(c.host, c.port, c.user),
      description: formatConnAddress(c.host, c.port, c.user)
    }));
  },
  subscribeItems: (listener) => {
    // 连接配置变更 + 运行时连接状态变更都触发侧栏刷新（状态点联动）
    const unsubConfig = subscribeSshConnections(listener);
    const unsubState = subscribeSshState(listener);
    return () => {
      unsubConfig();
      unsubState();
    };
  },
  NewDialog: NewSshConnectionModal,
  // 侧栏连接条目图标：终端 logo（SSH 无品牌图形，用模块图标替代状态点）
  renderItemIcon: () => <TerminalIcon size={16} />,
  // 点击连接条目 → 会话视图（自动连接 + 终端/SFTP 面板）
  renderItem: (item) => (
    <ViewSuspense>
      <SshSessionView key={item.id} connId={item.id} />
    </ViewSuspense>
  ),
  // 右键菜单：编辑 / 断开 / 删除连接
  contextMenuItems: (item) => {
    if (!loadSshConnection(item.id)) return null;
    return [
      { label: '编辑连接', kind: 'dialog' },
      {
        label: '断开连接',
        onSelect: () => {
          void window.yolen.disconnectSsh(item.id);
          if (getCurrentSshId() === item.id) setCurrentSshId(null);
        }
      },
      {
        label: '删除连接',
        danger: true,
        onSelect: () => {
          void window.yolen.disconnectSsh(item.id);
          deleteSshConnection(item.id);
        }
      }
    ];
  },
  // 右键「编辑连接」弹窗（预填连接配置；懒加载组件挂起时静默等待，不闪空白弹窗）
  renderContextDialog: (item, onClose) => {
    const connection = loadSshConnection(item.id);
    return connection ? (
      <Suspense fallback={null}>
        <NewSshConnectionModal initial={connection} onClose={onClose} />
      </Suspense>
    ) : null;
  }
};

/**
 * 跨模块公共入口：已保存的 SSH 连接列表（供 settings「数据清理」等模块统计与断开使用）。
 * 其他模块如需终端能力，一律走本入口，禁止直接 import 本模块内部 store。
 */
export function loadSshConnections(): SshConnectionConfig[] {
  return loadSshConnectionsFromStore();
}
