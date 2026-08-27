import { lazy, Suspense } from 'react';
import type { ModuleMeta } from '../types';
import type { SshConnectionConfig } from '@shared/types';
import { TerminalIcon } from '@/components/icons';
import { formatConnAddress } from '@/utils/connectionString';
import {
  deleteSshConnection,
  isSshConnectedLocal,
  loadSshConnection,
  loadSshConnections as loadSshConnectionsFromStore,
  refreshSshConnectedIds,
  replaceSshConnectedIds,
  subscribeSshConnections,
  subscribeSshState
} from './store';

// 新建/编辑弹窗懒加载（仅在打开弹窗时下载代码）
const NewSshConnectionModal = lazy(() =>
  import('./components/NewSshConnectionModal').then((m) => ({ default: m.NewSshConnectionModal }))
);

// 从主进程拉取已建立连接（渲染层 HMR 重载后补齐状态点；正常路径由 SSH_CONNECTED_CHANGED 推送维持）
void refreshSshConnectedIds();

/**
 * 终端模块注册。
 * 侧栏条目为保存的 SSH 连接（动态源）；点击条目打开/激活该连接的会话标签（多会话，
 * 标签由 App 的 useSshTabs 管理，会话视图渲染在 ModuleContent）。状态点反映主进程
 * 连接池（多个连接可同时在线）。本地终端（node-pty）已评估不计划。
 */
export const terminalModule: ModuleMeta = {
  key: 'terminal',
  label: '终端',
  description: 'SSH 远程终端（xterm.js + ssh2，支持 SFTP 文件传输、多会话标签）',
  icon: <TerminalIcon />,
  items: [],
  getDynamicItems: () => {
    return loadSshConnectionsFromStore().map((c) => ({
      id: c.id,
      name: c.name,
      // 状态点反映「实际已建立」的连接池（多连接可同时在线），不再受「当前连接」单点语义限制
      status: isSshConnectedLocal(c.id) ? ('online' as const) : ('offline' as const),
      subtitle: formatConnAddress(c.host, c.port, c.user),
      description: formatConnAddress(c.host, c.port, c.user)
    }));
  },
  subscribeItems: (listener) => {
    // 连接配置变更 + 连接池状态变更都触发侧栏刷新（状态点多连接联动）
    const unsubConfig = subscribeSshConnections(listener);
    const unsubState = subscribeSshState(listener);
    // 主进程连接池推送（连接建立/断开/服务端掉线）→ 同步本地镜像 → subscribeSshState 触发刷新
    const unsubPush = window.yolen.onSshConnectedChanged((ids) => {
      replaceSshConnectedIds(ids);
    });
    return () => {
      unsubConfig();
      unsubState();
      unsubPush();
    };
  },
  NewDialog: NewSshConnectionModal,
  // 侧栏连接条目图标：终端 logo（SSH 无品牌图形，用模块图标替代状态点）
  renderItemIcon: () => <TerminalIcon size={16} />,
  // 右键菜单：编辑 / 断开 / 删除连接
  contextMenuItems: (item) => {
    if (!loadSshConnection(item.id)) return null;
    return [
      { label: '编辑连接', kind: 'dialog' },
      {
        label: '断开连接',
        onSelect: () => {
          void window.yolen.disconnectSsh(item.id);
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
