import type { ModuleMeta } from '@/features';
import type { TableTab } from '@/features/types';
import type { ModuleItem } from '@shared/types';
import { TabBar } from '@/components/ui/TabBar';
import { loadConnection } from '@/features/database/store';
import { TableDataView } from '@/features/database/components/TableDataView';
import { EmptyState } from '@/components/ui/EmptyState';
import appIcon from '@/assets/icon.png';

interface Props {
  module: ModuleMeta;
  item: ModuleItem | null;
  /** 当前选中条目 id（含树形叶子节点，可能不在顶层 items 中） */
  selectedId: string | null;
  /** 已打开的表标签（多表标签页） */
  tabs: TableTab[];
  activeTabId: string | null;
  onActivateTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  /** 关闭除指定标签外的所有标签 */
  onCloseOthers?: (id: string) => void;
  /** 关闭全部标签 */
  onCloseAll?: () => void;
}

/** 右侧大窗口：标签页（多表）优先，其次模块自定义视图 / 叶子视图 / 空状态 */
export default function ModuleContent({
  module,
  item,
  selectedId,
  tabs,
  activeTabId,
  onActivateTab,
  onCloseTab,
  onCloseOthers,
  onCloseAll
}: Props) {
  // 多表标签页：有激活的表 → 表名标题栏（最顶）→ 标签栏 → 表数据视图
  const activeTab = tabs.find((t) => t.id === activeTabId);
  if (activeTab) {
    const connName = loadConnection(activeTab.connId)?.name ?? '';
    return (
      <section className="module-page module-page--full">
        <header className="table-view-header">
          <div className="table-view-title">
            <span className="table-view-name">{activeTab.table}</span>
            <span className="table-view-meta">
              {activeTab.database} · {connName}
            </span>
          </div>
        </header>
        <TabBar
          tabs={tabs}
          activeId={activeTabId}
          onActivate={onActivateTab}
          onClose={onCloseTab}
          onCloseOthers={onCloseOthers}
          onCloseAll={onCloseAll}
        />
        <TableDataView
          key={activeTab.id}
          connectionId={activeTab.connId}
          database={activeTab.database}
          schema={activeTab.schema}
          table={activeTab.table}
        />
      </section>
    );
  }

  if (!item) {
    // 树形叶子节点（不在顶层 items）由模块 renderSelected 自定义渲染
    if (selectedId) {
      const leafContent = module.renderSelected?.(selectedId);
      if (leafContent != null) {
        return <section className="module-page module-page--full">{leafContent}</section>;
      }
    }
    return (
      <section className="module-page">
        <EmptyState
          icon={<img src={appIcon} alt="YoLen" className="empty-state-logo" />}
          title={`暂无${module.label}连接`}
          description={`点击侧栏右上角「+」创建你的第一个${module.label}连接。`}
        />
      </section>
    );
  }

  // 模块自定义内容优先（如设置-外观页）；无内容时右侧保持空白
  const customContent = module.renderItem?.(item);
  if (customContent != null) {
    return <section className="module-page">{customContent}</section>;
  }
  return <section className="module-page module-page--empty" />;
}
