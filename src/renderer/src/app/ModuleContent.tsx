import { lazy } from 'react';
import type { ModuleMeta } from '@/features';
import type { TableTab } from '@/features/types';
import type { ModuleItem } from '@shared/types';
import { dbKindCapabilities } from '@shared/types';
import { TabBar } from '@/components/ui/TabBar';
import { ViewSuspense } from '@/components/ui/ViewSuspense';
import { loadConnectionById } from '@/features/database';
import { loadSshConnection } from '@/features/terminal/store';
import { formatConnAddress } from '@/utils/connectionString';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';
import { TableIcon } from '@/components/icons';

// 数据库视图组件按需加载（打开表标签/控制台时才下载对应代码）
const TableDataView = lazy(() =>
  import('@/features/database/components/views/TableDataView').then((m) => ({
    default: m.TableDataView
  }))
);
const RedisKeyView = lazy(() =>
  import('@/features/database/components/views/RedisKeyView').then((m) => ({
    default: m.RedisKeyView
  }))
);
const DocCollectionView = lazy(() =>
  import('@/features/database/components/views/DocCollectionView').then((m) => ({
    default: m.DocCollectionView
  }))
);
// InfluxDB Measurement 只读预览（family=ts）
const MeasurementView = lazy(() =>
  import('@/features/database/components/views/MeasurementView').then((m) => ({
    default: m.MeasurementView
  }))
);
const SqlConsoleView = lazy(() =>
  import('@/features/database/components/views/SqlConsoleView').then((m) => ({
    default: m.SqlConsoleView
  }))
);
// 终端会话视图（含 xterm）按需加载
const SshSessionView = lazy(() =>
  import('@/features/terminal/components/SshSessionView').then((m) => ({
    default: m.SshSessionView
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
  /** 已打开的 SSH 会话标签（终端多会话；连接 id 列表） */
  sshTabs: string[];
  activeSshTabId: string | null;
  onActivateSshTab: (id: string) => void;
  onCloseSshTab: (id: string) => void;
  onCloseSshOthers?: (id: string) => void;
  onCloseSshAll?: () => void;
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
  onCloseAll,
  sshTabs,
  activeSshTabId,
  onActivateSshTab,
  onCloseSshTab,
  onCloseSshOthers,
  onCloseSshAll
}: Props) {
  // 多表标签页：仅在数据库模块下渲染（切到其他模块不显示表视图，但标签保留）
  const activeTab = module.key === 'database' ? tabs.find((t) => t.id === activeTabId) : undefined;

  // ── 标签保活（已打开的视图常驻 DOM，仅切换可见性）──
  // 此前各视图用 key={activeTab.id} 单实例渲染，切标签即卸载重挂：
  // SQL 控制台丢掉未执行的草稿，表视图丢掉排序/分页/已加载行并重新建连重查。
  // 终端会话早已用 pane 常驻解决同一个问题（见下方 ssh-tab-panes），这里对齐该做法。
  // 直接以 tabs 为数据源：每个标签只挂载一次，关闭标签即自然卸载，无需额外的「已访问」集合。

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

  // ── SSH 会话跨模块保活 ──
  // 此前 ssh-tab-panes 只在终端模块分支内渲染：切到其他模块整个子树卸载，返回终端时
  // SshSessionView 重挂 → startSshShell 让主进程销毁并重建远端 shell（vim / htop /
  // tail -f 等前台进程被杀、scrollback 全丢）。现在会话区块固定渲染在同一 React 位置，
  // 非终端模块下整体 display:none 保活（xterm 常驻收流、滚动缓冲不丢），切回终端只是
  // 恢复可见性——与模块内切标签的保活机制完全一致。
  const sshVisible = module.key === 'terminal' && activeSshTabId !== null;
  const sshTabMeta = sshTabs.map((id) => {
    const cfg = loadSshConnection(id);
    return {
      id,
      label: cfg?.name || id,
      badge: cfg ? formatConnAddress(cfg.host, cfg.port, cfg.user) : undefined
    };
  });
  // ── 标签栏三行封顶：溢出时淘汰最早打开的标签 ──
  // tabs / sshTabs 数组顺序即打开顺序，最左 = 最早打开。静默关闭：连开多个标签时
  // 一次可能连关好几个，逐条提示只会把屏幕刷满。
  const closeEarliestTab = () => {
    const first = tabs[0];
    if (!first) return;
    onCloseTab(first.id);
  };
  const closeEarliestSshTab = () => {
    const first = sshTabs[0];
    if (!first) return;
    onCloseSshTab(first);
  };

  const sshSection =
    sshTabs.length > 0 ? (
      <ViewSuspense>
        <section
          className={`module-page module-page--full${sshVisible ? '' : ' ssh-keepalive-hidden'}`}
        >
          <TabBar
            tabs={sshTabMeta}
            activeId={activeSshTabId}
            onActivate={onActivateSshTab}
            onClose={onCloseSshTab}
            onCloseOthers={onCloseSshOthers}
            onCloseAll={onCloseSshAll}
            onOverflow={closeEarliestSshTab}
          />
          <div className="ssh-tab-panes">
            {sshTabs.map((id) => (
              <div key={id} className={`ssh-tab-pane${id === activeSshTabId ? ' active' : ''}`}>
                <SshSessionView connId={id} />
              </div>
            ))}
          </div>
        </section>
      </ViewSuspense>
    ) : null;

  /**
   * 标签视图顶部信息条（表视图与控制台共用同一结构）：只放「连接徽章 + 表注释」。
   * 对象名已在标签栏上，这里不重复；两个分支结构一致，切标签时这一条始终在、不跳动。
   */
  const renderTabHeader = (connId: string, comment?: string) => {
    const conn = loadConnectionById(connId);
    const kind = conn?.kind;
    if (!conn?.name && !comment) return null;
    return (
      <header className="table-view-header">
        <div className="table-view-title">
          {conn?.name && (
            <span className={`db-kind-badge db-kind--${kind}`}>
              {kind && <DbBrandIcon kind={kind} size={20} />}
              {conn.name}
            </span>
          )}
          {comment && <span className="table-view-desc">{comment}</span>}
        </div>
      </header>
    );
  };

  /** 非终端会话内容（数据库标签视图 / 模块自定义视图 / 叶子视图 / 空状态） */
  const renderRest = () => {
    // SQL 控制台标签：大编辑区 + 结果区（无表名标题行）
    if (activeTab?.type === 'console') {
      return (
        <ViewSuspense>
          <section className="module-page module-page--full">
            {/* 顶部信息条与标签栏同一行：表标签 ⇄ 控制台标签切换时这一条始终在，不会消失或跳动。
                顺序固定为「信息条 → 标签栏 → 内容」 */}
            <TabBar
              leading={renderTabHeader(activeTab.connId)}
              tabs={tabs.map(toTabMeta)}
              activeId={activeTabId}
              onActivate={onActivateTab}
              onClose={onCloseTab}
              onCloseOthers={onCloseOthers}
              onCloseAll={onCloseAll}
              onOverflow={closeEarliestTab}
            />
            {/* 控制台同样保活：切标签不丢未执行的 SQL 草稿、已执行结果与滚动位置 */}
            <div className="keepalive-panes">
              {tabs
                .filter((t) => t.type === 'console')
                .map((tab) => (
                  <div
                    key={tab.id}
                    className={`keepalive-pane${tab.id === activeTab.id ? ' active' : ''}`}
                  >
                    <SqlConsoleView
                      connectionId={tab.connId}
                      database={tab.database || undefined}
                      schema={tab.schema || undefined}
                      consoleId={tab.id}
                      initialSql={tab.initialSql}
                    />
                  </div>
                ))}
            </div>
          </section>
        </ViewSuspense>
      );
    }

    if (activeTab) {
      // 每个 pane 各自按所属连接的 family 分发：不同标签可能来自不同类型的连接，
      // 不能沿用「全局 activeTab 的 family」一次性决定（保活后同时存在多个视图）
      const renderTabView = (tab: TableTab) => {
        const tabKind = loadConnectionById(tab.connId)?.kind;
        const tabFamily = tabKind ? dbKindCapabilities(tabKind).family : 'relational';
        if (tabFamily === 'redis') {
          return (
            <RedisKeyView connectionId={tab.connId} database={tab.database} keyName={tab.table} />
          );
        }
        if (tabFamily === 'doc' && (tabKind === 'mongodb' || tabKind === 'es')) {
          return (
            <DocCollectionView
              connectionId={tab.connId}
              kind={tabKind}
              database={tab.database}
              resource={tab.table}
            />
          );
        }
        if (tabFamily === 'ts' && tabKind === 'influxdb') {
          return (
            <MeasurementView connectionId={tab.connId} database={tab.database} table={tab.table} />
          );
        }
        if (tabFamily === 'relational') {
          return (
            <TableDataView
              connectionId={tab.connId}
              database={tab.database}
              schema={tab.schema}
              table={tab.table}
            />
          );
        }
        return null;
      };
      return (
        <ViewSuspense>
          <section className="module-page module-page--full">
            {/* 表名标题行与标签栏同一行：与控制台分支同一顺序（信息条 → 标签栏 → 内容） */}
            <TabBar
              leading={renderTabHeader(activeTab.connId, activeTab.comment)}
              tabs={tabs.map(toTabMeta)}
              activeId={activeTabId}
              onActivate={onActivateTab}
              onClose={onCloseTab}
              onCloseOthers={onCloseOthers}
              onCloseAll={onCloseAll}
              onOverflow={closeEarliestTab}
            />
            {/* 表/集合视图保活：切标签不丢排序、分页、已加载行，也不再重新建连重查 */}
            <div className="keepalive-panes">
              {tabs
                .filter((t) => t.type !== 'console')
                .map((tab) => (
                  <div
                    key={tab.id}
                    className={`keepalive-pane${tab.id === activeTab.id ? ' active' : ''}`}
                  >
                    {renderTabView(tab)}
                  </div>
                ))}
            </div>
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
  };

  // sshSection 必须始终占据同一 React 位置（子节点 0）：跨模块切换时实例不卸载。
  // 终端会话可见时其余内容不渲染；其余内容可见时会话区块整体 display:none。
  return (
    <>
      {sshSection}
      {sshVisible ? null : renderRest()}
    </>
  );
}
