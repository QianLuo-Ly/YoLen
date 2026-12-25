import { useState } from 'react';
import type { ModuleItem } from '@shared/types';
import type { ApiRequestItem } from '@shared/types';
import { TabBar } from '@/components/ui/TabBar';
import { RequestEditor } from '../editor/RequestEditor';
import { WebSocketPanel } from '../panels/WebSocketPanel';
import { SsePanel } from '../panels/SsePanel';
import { GraphqlPanel } from '../panels/GraphqlPanel';
import { SocketIoPanel } from '../panels/SocketIoPanel';
import { loadRequest, updateRequest } from '../../utils/store';
import { kindBadge } from '../../utils/methodColor';
import { computeTabsAfterClose } from '@/utils/tabClose';

/**
 * 按请求类型渲染对应协议面板（多标签内容区用）。
 * 各面板的 onChange 统一走 updateRequest(id, patch)：每个面板有各自的防抖定时器，
 * 传 {...req, ...patch} 会让先触发的定时器用旧快照覆盖刚写的字段。
 */
function renderRequestEditor(req: ApiRequestItem | null | undefined) {
  if (!req) {
    // 未打开请求：右侧保持空白（全项目统一，不显示提示文案）
    return null;
  }
  if (req.kind === 'websocket') return <WebSocketPanel key={req.id} request={req} />;
  if (req.kind === 'sse')
    return (
      <SsePanel
        key={req.id}
        url={req.url}
        headers={req.headers}
        onChange={(patch) => updateRequest(req.id, patch)}
      />
    );
  if (req.kind === 'graphql')
    return (
      <GraphqlPanel
        key={req.id}
        url={req.url}
        headers={req.headers}
        body={req.body}
        onChange={(patch) => updateRequest(req.id, patch)}
      />
    );
  if (req.kind === 'socketio')
    return (
      <SocketIoPanel
        key={req.id}
        url={req.url}
        onChange={(patch) => updateRequest(req.id, patch)}
      />
    );
  return <RequestEditor key={req.id} request={req} />;
}

/** API 内容区：多请求标签栏（类数据库多表标签），可同时打开多个请求并切换查看 */
export function ApiTabsView({ item }: { item: ModuleItem }) {
  // 初始化标签：仅当 item.id 是有效请求时才打开标签（分组节点 id 如 col_xxx / __ungrouped__ 不应作为标签）
  const isValidRequest = loadRequest(item.id) != null;
  const [tabIds, setTabIds] = useState<string[]>(isValidRequest ? [item.id] : []);
  const [activeId, setActiveId] = useState<string | null>(isValidRequest ? item.id : null);

  // 请求可能在别处被删除（侧栏 / 右键菜单）：残留的 id 会让标签显示成 `req_xxx`、
  // 内容区渲染出空的 pane，`computeTabsAfterClose` 也会把它当成活动标签参与关闭策略。
  // 清理放在 render 期间（与下方 item.id 同步同一模式），全部有效时不触发状态更新。
  if (tabIds.some((id) => loadRequest(id) == null)) {
    const alive = tabIds.filter((id) => loadRequest(id) != null);
    setTabIds(alive);
    if (!activeId || loadRequest(activeId) == null) setActiveId(alive[0] ?? null);
  }

  // 侧栏选中变化 → 打开该请求标签并激活（已打开则仅激活）。
  // 用「render 期间调整状态」模式（React 官方推荐，替代 effect 中的 setState）
  const [prevItemId, setPrevItemId] = useState(item.id);
  if (prevItemId !== item.id) {
    setPrevItemId(item.id);
    // 仅当新选中的是有效请求时才打开标签
    if (loadRequest(item.id)) {
      setTabIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
      setActiveId(item.id);
    } else {
      // 选中的是分组节点，不打开标签，保持当前激活标签（或清空）
      setActiveId((prev) => (prev && loadRequest(prev) ? prev : null));
    }
  }

  const closeTab = (id: string) => {
    // 复用 utils/tabClose 的统一关闭策略（左邻→右邻→最后一个），
    // 先由外部计算 next 再更新（不在 updater 内做副作用，StrictMode 下会执行两次）
    const next = computeTabsAfterClose(
      tabIds.map((t) => ({ id: t })),
      activeId,
      id
    );
    setTabIds(next.tabs.map((t) => t.id));
    setActiveId(next.activeId);
  };

  const closeOthers = (id: string) => {
    setTabIds([id]);
    setActiveId(id);
  };

  const closeAll = () => {
    setTabIds([]);
    setActiveId(null);
  };

  const tabs = tabIds.map((id) => {
    const r = loadRequest(id);
    if (!r) return { id, label: id, badge: '?' };
    const b = kindBadge(r);
    return {
      id,
      label: r.name,
      // 彩色方法徽标（GET/POST/WS/SSE… 各自配色，与请求一致）
      icon: <span className={`method-tag method-${b.toLowerCase()}`}>{b}</span>
    };
  });

  return (
    <div className="api-tabs-view">
      <TabBar
        tabs={tabs}
        activeId={activeId}
        onActivate={setActiveId}
        onClose={closeTab}
        onCloseOthers={closeOthers}
        onCloseAll={closeAll}
      />
      <div className="api-tabs-content">
        {tabIds.length === 0
          ? renderRequestEditor(null)
          : // 所有已打开标签的编辑器保持挂载（非激活隐藏），切换时不丢失编辑内容与响应结果
            tabIds.map((id) => (
              <div
                key={id}
                className="api-tab-pane"
                style={{ display: id === activeId ? undefined : 'none' }}
              >
                {renderRequestEditor(loadRequest(id))}
              </div>
            ))}
      </div>
    </div>
  );
}
