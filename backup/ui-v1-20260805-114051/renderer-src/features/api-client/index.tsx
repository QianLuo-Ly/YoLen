import type { ModuleMeta } from '../types';
import { ApiIcon, StarIcon } from '@/components/icons';
import { RequestEditor } from './components/RequestEditor';
import { WebSocketPanel } from './components/WebSocketPanel';
import { NewRequestModal } from './components/NewRequestModal';
import { ApiSidebarExtra } from './components/ApiSidebarExtra';
import { loadRequest, loadRequests, subscribeRequests, toggleFavorite } from './store';

/**
 * API 客户端模块注册。
 * 侧栏条目为保存的请求（动态源）；点击条目进入请求编辑器 / WebSocket 面板。
 */
export const apiClientModule: ModuleMeta = {
  key: 'api',
  label: 'API 客户端',
  description: 'HTTP 请求调试与 WebSocket 连接（类似 Apifox / Postman 的核心能力）',
  icon: <ApiIcon />,
  items: [],
  getDynamicItems: () =>
    loadRequests()
      // 收藏的请求置顶
      .sort((a, b) => Number(b.favorite ?? false) - Number(a.favorite ?? false))
      .map((r) => ({
        id: r.id,
        name: r.name,
        subtitle: `${r.kind === 'websocket' ? 'WS' : r.method} ${r.url}`,
        description: r.url
      })),
  subscribeItems: (listener) => subscribeRequests(listener),
  NewDialog: NewRequestModal,
  renderItem: (item) => {
    const req = loadRequest(item.id);
    if (!req) return null;
    return req.kind === 'websocket' ? (
      <WebSocketPanel key={req.id} request={req} />
    ) : (
      <RequestEditor key={req.id} request={req} />
    );
  },
  // 侧栏条目右侧的「收藏」按钮（收藏的请求置顶显示）
  renderItemAction: (item) => {
    const req = loadRequest(item.id);
    if (!req) return null;
    return (
      <button
        className={`sidebar-item-action${req.favorite ? ' active' : ''}`}
        title={req.favorite ? '取消收藏' : '收藏'}
        onClick={(e) => {
          e.stopPropagation();
          toggleFavorite(req.id);
        }}
      >
        <StarIcon size={13} />
      </button>
    );
  },
  // 侧栏头部下方的工具区：请求历史 + 环境变量
  renderSidebarExtra: () => <ApiSidebarExtra />,
  todo: ['请求编辑器（方法 / URL / Headers / Body）', '响应预览与格式化', 'WebSocket 连接', '请求历史与收藏', '环境变量管理']
};
