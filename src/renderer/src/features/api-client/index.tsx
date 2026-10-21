import { lazy, Suspense } from 'react';
import type { ModuleItem, ApiRequestItem } from '@shared/types';
import type { ModuleMeta } from '../types';
import { ApiIcon, StarIcon } from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';
import { OPEN_API_REQUEST_EVENT } from '../types';
import { kindBadge } from './utils/methodColor';
import {
  createBlankRequest,
  loadCollections,
  loadRequest,
  loadRequests,
  saveRequest,
  subscribeRequests,
  toggleFavorite,
  UNGROUPED_ID
} from './utils/store';

// 重组件懒加载：请求编辑器/新建弹窗/侧栏工具区/分组弹窗仅在用到时下载代码
const NewRequestModal = lazy(() =>
  import('./components/modals/NewRequestModal').then((m) => ({ default: m.NewRequestModal }))
);
const ApiSidebarExtra = lazy(() =>
  import('./components/views/ApiSidebarExtra').then((m) => ({ default: m.ApiSidebarExtra }))
);
const ApiTabsView = lazy(() =>
  import('./components/views/ApiTabsView').then((m) => ({ default: m.ApiTabsView }))
);
const CollectionModal = lazy(() =>
  import('./components/modals/CollectionModal').then((m) => ({ default: m.CollectionModal }))
);
const MoveToCollectionModal = lazy(() =>
  import('./components/modals/MoveToCollectionModal').then((m) => ({
    default: m.MoveToCollectionModal
  }))
);

/**
 * 跨模块公共入口：创建并打开一个 API 请求（供 database 等模块联动调用）。
 * 各模块只允许通过本入口与 api-client 交互，不直接 import 内部 store。
 */
export function createAndOpenApiRequest(init: Partial<ApiRequestItem>): void {
  const req = createBlankRequest('http', init);
  saveRequest(req);
  window.dispatchEvent(new CustomEvent(OPEN_API_REQUEST_EVENT, { detail: req.id }));
}

/** 请求 → 侧栏叶子条目 */
function toItem(r: {
  id: string;
  name: string;
  kind: string;
  method?: string;
  url: string;
}): ModuleItem {
  return {
    id: r.id,
    name: r.name,
    badge: kindBadge(r),
    // 侧栏只显示「方法徽标 + 请求名称」，URL 留到详情区展示
    description: r.url
  };
}

/**
 * API 调试模块注册。
 * 侧栏按「收藏区 + 分组 + 未分组」树形展示保存的请求；
 * 点击请求条目打开请求标签，可多标签切换。
 */
export const apiClientModule: ModuleMeta = {
  key: 'api',
  label: 'API 调试',
  description:
    'HTTP / WebSocket / SSE / GraphQL / Socket.IO 调试（类似 Apifox / Postman 核心能力）',
  icon: <ApiIcon />,
  items: [],
  /** 分组节点默认展开，收藏区 / 未分组区也默认展开 */
  defaultExpandedIds: () => ['__favorites__', ...loadCollections().map((c) => c.id), UNGROUPED_ID],
  getDynamicItems: () => {
    // 拷贝后排序，避免原地 sort 污染 store 内存缓存（排序会被持久化写回）
    const requests = [...loadRequests()].sort(
      (a, b) => Number(b.favorite ?? false) - Number(a.favorite ?? false)
    );
    const groups: ModuleItem[] = [];

    // 收藏区（始终置顶，独立于分组）
    const favs = requests.filter((r) => r.favorite);
    if (favs.length > 0) {
      groups.push({
        id: '__favorites__',
        name: '收藏',
        description: '',
        expandable: true,
        selectable: false,
        children: favs.map(toItem)
      });
    }

    // 分组（空分组也展示，展开后待放入请求）
    for (const col of loadCollections()) {
      const children = requests.filter((r) => r.collectionId === col.id).map(toItem);
      groups.push({
        id: col.id,
        name: col.name,
        description: '',
        expandable: true,
        selectable: false,
        children
      });
    }

    // 未分组（系统默认组，常驻显示；排除已收藏，避免三处重复）
    const ungrouped = requests.filter((r) => !r.collectionId && !r.favorite).map(toItem);
    groups.push({
      id: UNGROUPED_ID,
      name: '未分组',
      description: '',
      expandable: true,
      selectable: false,
      children: ungrouped
    });

    // 分组顺序契约：收藏置顶 → 分组按创建顺序 → 未分组固定垫底
    return groups.sort((a, b) => {
      const rank = (id: string): number => {
        if (id === '__favorites__') return 0;
        if (id === UNGROUPED_ID) return 2;
        return 1;
      };
      return rank(a.id) - rank(b.id);
    });
  },
  subscribeItems: (listener) => subscribeRequests(listener),
  NewDialog: NewRequestModal,
  renderItem: (item: ModuleItem) => (
    <ViewSuspense>
      <ApiTabsView item={item} />
    </ViewSuspense>
  ),
  // 树形叶子节点（分组下的请求）选中后渲染：分组后请求不在顶层 items，需经 renderSelected 打开
  renderSelected: (id: string) => {
    const req = loadRequest(id);
    if (!req) return null;
    return (
      <ViewSuspense>
        <ApiTabsView item={toItem(req)} />
      </ViewSuspense>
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
  // 侧栏头部下方的工具区：历史 / 环境变量 / 新建分组入口（挂起时静默等待）
  renderSidebarExtra: () => (
    <Suspense fallback={null}>
      <ApiSidebarExtra />
    </Suspense>
  ),
  // 右键菜单：请求 → 移动到分组；分组 → 重命名 / 删除
  contextMenuItems: (item) => {
    // 分组节点
    if (item.id.startsWith('col_')) {
      return [
        { label: '重命名分组', kind: 'dialog', dialogKey: 'rename' },
        { label: '删除分组', danger: true, kind: 'dialog', dialogKey: 'delete' }
      ];
    }
    // 固定区（收藏 / 未分组）无操作
    if (item.id === UNGROUPED_ID || item.id === '__favorites__') return null;
    // 请求节点
    return [{ label: '移动到分组', kind: 'dialog', dialogKey: 'move' }];
  },
  renderContextDialog: (item, onClose, dialogKey) => {
    // 懒加载组件挂起时静默等待，不闪空白弹窗
    if (dialogKey === 'rename' && item.id.startsWith('col_')) {
      return (
        <Suspense fallback={null}>
          <CollectionModal collectionId={item.id} onClose={onClose} />
        </Suspense>
      );
    }
    if (dialogKey === 'delete' && item.id.startsWith('col_')) {
      return (
        <Suspense fallback={null}>
          <CollectionModal collectionId={item.id} deleteMode onClose={onClose} />
        </Suspense>
      );
    }
    if (dialogKey === 'move') {
      return (
        <Suspense fallback={null}>
          <MoveToCollectionModal requestId={item.id} onClose={onClose} />
        </Suspense>
      );
    }
    return null;
  }
};
