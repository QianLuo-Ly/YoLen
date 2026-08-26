import { lazy } from 'react';
import type { ModuleMeta } from '@/features';
import type { TableTab } from '@/features/types';
import type { ModuleItem } from '@shared/types';
import { TabBar } from '@/components/ui/TabBar';
import { ViewSuspense } from '@/components/ui/ViewSuspense';
import { loadConnectionById } from '@/features/database';
import { DbBrandIcon } from '@/components/ui/DbBrandIcon';
import { TableIcon } from '@/components/icons';

// 数据库视图组件按需加载（打开表标签/控制台时才下载对应代码）
const TableDataView = lazy(() =>
  import('@/features/database/components/TableDataView').then((m) => ({ default: m.TableDataView }))
);
const RedisKeyView = lazy(() =>
  import('@/features/database/components/RedisKeyView').then((m) => ({ default: m.RedisKeyView }))
);
const DocCollectionView = lazy(() =>
  import('@/features/database/components/DocCollectionView').then((m) => ({
    default: m.DocCollectionView
  }))
);
const SqlConsoleView = lazy(() =>
  import('@/features/database/components/SqlConsoleView').then((m) => ({
    default: m.SqlConsoleView
  }))
);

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
  // 多表标签页：仅在数据库模块下渲染（切到其他模块不显示表视图，但标签保留）
  const activeTab = module.key === 'database' ? tabs.find((t) => t.id === activeTabId) : undefined;

  // 标签栏条目：SQL 控制台标签显示所属连接的数据库品牌 logo；表标签显示表格图标
  const toTabMeta = (t: TableTab) => {
    const kind = t.type === 'console' ? loadConnectionById(t.connId)?.kind : undefined;
    return {
      id: t.id,
      label: t.label,
      description: t.comment,
      icon:
        t.type === 'console' && kind ? (
          <DbBrandIcon kind={kind} size={14} />
        ) : (
          <TableIcon size={13} />
        )
    };
  };

  // SQL 控制台标签：大编辑区 + 结果区（无表名标题行）
  if (activeTab?.type === 'console') {
    return (
      <ViewSuspense>
        <section className="module-page module-page--full">
          <TabBar
            tabs={tabs.map(toTabMeta)}
            activeId={activeTabId}
            onActivate={onActivateTab}
            onClose={onCloseTab}
            onCloseOthers={onCloseOthers}
            onCloseAll={onCloseAll}
          />
          <SqlConsoleView
            key={activeTab.id}
            connectionId={activeTab.connId}
            database={activeTab.database || undefined}
            schema={activeTab.schema || undefined}
            consoleId={activeTab.id}
          />
        </section>
      </ViewSuspense>
    );
  }

  if (activeTab) {
    const conn = loadConnectionById(activeTab.connId);
    const connName = conn?.name ?? '';
    const kind = conn?.kind;
    return (
      <ViewSuspense>
        <section className="module-page module-page--full">
          {/* 表名标题行：当前激活表名 + 连接徽章 + 表注释（薄版，紧贴标签栏） */}
          <header className="table-view-header">
            <div className="table-view-title">
              <span className="table-view-name">{activeTab.table}</span>
              {connName && (
                <span className={`db-kind-badge db-kind--${kind}`}>
                  {kind && <DbBrandIcon kind={kind} size={16} />}
                  {connName}
                </span>
              )}
              {activeTab.comment && <span className="table-view-desc">{activeTab.comment}</span>}
            </div>
          </header>
          <TabBar
            tabs={tabs.map(toTabMeta)}
            activeId={activeTabId}
            onActivate={onActivateTab}
            onClose={onCloseTab}
            onCloseOthers={onCloseOthers}
            onCloseAll={onCloseAll}
          />
          {kind === 'redis' && (
            <RedisKeyView
              key={activeTab.id}
              connectionId={activeTab.connId}
              database={activeTab.database}
              keyName={activeTab.table}
            />
          )}
          {kind === 'mongodb' && (
            <DocCollectionView
              key={activeTab.id}
              connectionId={activeTab.connId}
              kind="mongodb"
              database={activeTab.database}
              resource={activeTab.table}
            />
          )}
          {kind === 'es' && (
            <DocCollectionView
              key={activeTab.id}
              connectionId={activeTab.connId}
              kind="es"
              resource={activeTab.database}
            />
          )}
          {(!kind ||
            kind === 'mysql' ||
            kind === 'mariadb' ||
            kind === 'doris' ||
            kind === 'postgres' ||
            kind === 'oracle' ||
            kind === 'mssql' ||
            kind === 'clickhouse' ||
            kind === 'sqlite') && (
            <TableDataView
              key={activeTab.id}
              connectionId={activeTab.connId}
              database={activeTab.database}
              schema={activeTab.schema}
              table={activeTab.table}
            />
          )}
        </section>
      </ViewSuspense>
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
    // 右侧无展示内容：保持空白（全项目统一，不显示提示文案）
    return <section className="module-page module-page--empty" />;
  }

  // 模块自定义内容优先（如设置-外观页）；无内容时右侧保持空白
  const customContent = module.renderItem?.(item);
  if (customContent != null) {
    return <section className="module-page">{customContent}</section>;
  }
  return <section className="module-page module-page--empty" />;
}
