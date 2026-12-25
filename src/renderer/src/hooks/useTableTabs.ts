import { useCallback, useEffect, useState } from 'react';
import {
  CONNECTION_DELETED_EVENT,
  LEAF_OPEN_EVENT,
  TABLE_COMMENT_EVENT,
  parseTableTab,
  type TableTab
} from '@/features/types';
import { loadConnection } from '@/features/database/store';
import { loadConnectionById } from '@/features/database';
import { computeTabsAfterClose } from '@/utils/tabClose';

/** 表标签页状态：tabs 与 activeTabId 必须同时更新，同批次连关两个标签时才不会错位 */
export interface TableTabsState {
  tabs: TableTab[];
  activeTabId: string | null;
}

/**
 * 关闭指定标签后的完整状态（复用 utils/tabClose 的统一策略）。
 * @param prev 关闭前的标签页状态
 * @param closingId 正在关闭的标签 id
 * @returns 关闭后的标签页状态
 */
export function computeTableTabsAfterClose(
  prev: TableTabsState,
  closingId: string
): TableTabsState {
  const next = computeTabsAfterClose(prev.tabs, prev.activeTabId, closingId);
  return { tabs: next.tabs, activeTabId: next.activeId };
}

/**
 * 多表标签页（顶部标签栏）状态与操作：双击表 → 加入标签并激活；
 * 连接删除 → 清理失效标签；表注释回传 → 更新标签标题。SQL 控制台标签由
 * openConsoleTab 创建（调用方负责切换模块）。
 */
export function useTableTabs() {
  const [state, setState] = useState<TableTabsState>({ tabs: [], activeTabId: null });

  // 双击表（叶子节点）→ 打开表数据标签并激活
  useEffect(() => {
    const onLeafOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      const parsed = id ? parseTableTab(id) : null;
      if (!parsed) return;
      setState((prev) => ({
        tabs: prev.tabs.some((t) => t.id === id)
          ? prev.tabs
          : [
              ...prev.tabs,
              { id, ...parsed, label: parsed.table, kind: loadConnection(parsed.connId)?.kind }
            ],
        activeTabId: id
      }));
    };
    window.addEventListener(LEAF_OPEN_EVENT, onLeafOpen);
    return () => window.removeEventListener(LEAF_OPEN_EVENT, onLeafOpen);
  }, []);

  // 连接被删除：清理指向该连接的表标签（避免渲染指向已删配置的失效视图）
  useEffect(() => {
    const onConnDeleted = (e: Event) => {
      const connId = (e as CustomEvent<string>).detail;
      if (!connId) return;
      setState((prev) => {
        const tabs = prev.tabs.filter((t) => t.connId !== connId);
        const active = prev.tabs.find((t) => t.id === prev.activeTabId);
        return {
          tabs,
          activeTabId: active && active.connId === connId ? null : prev.activeTabId
        };
      });
    };
    window.addEventListener(CONNECTION_DELETED_EVENT, onConnDeleted);
    return () => window.removeEventListener(CONNECTION_DELETED_EVENT, onConnDeleted);
  }, []);

  // 表注释回传：内容区连接就绪后拉取成功，更新对应标签的 comment（表名旁展示）
  useEffect(() => {
    const onComment = (e: Event) => {
      const { tabId, comment } = (e as CustomEvent<{ tabId: string; comment: string }>).detail;
      if (!tabId || !comment) return;
      setState((prev) => ({
        ...prev,
        tabs: prev.tabs.map((t) => (t.id === tabId ? { ...t, comment } : t))
      }));
    };
    window.addEventListener(TABLE_COMMENT_EVENT, onComment);
    return () => window.removeEventListener(TABLE_COMMENT_EVENT, onComment);
  }, []);

  /** 新建 SQL 控制台标签并激活（调用方负责切换到数据库模块）。
   *  opts.database / opts.schema 为打开时绑定的库 / schema（右键库/schema 节点进入时携带），
   *  控制台内执行前会自动切换会话上下文到该库；
   *  opts.initialSql 为创建时预填进编辑器的 SQL（如终端日志「用该值查库」联动带入，seed 一次）。 */
  const openConsoleTab = useCallback(
    (connId: string, opts?: { database?: string; schema?: string; initialSql?: string }) => {
      const id = `console|${crypto.randomUUID()}`;
      const database = opts?.database ?? '';
      const schema = opts?.schema ?? '';
      const bound = database ? (schema ? `${database}/${schema}` : database) : '';
      // 标签按连接的查询语言命名（InfluxDB 用 Flux，其余为 SQL）；连接缺失回退 SQL
      const kind = loadConnectionById(connId)?.kind;
      const consoleLabel = kind === 'influxdb' ? 'Flux 控制台' : 'SQL 控制台';
      setState((prev) => ({
        tabs: [
          ...prev.tabs,
          {
            id,
            connId,
            database,
            schema,
            table: '',
            label: bound ? `${consoleLabel} · ${bound}` : consoleLabel,
            type: 'console',
            initialSql: opts?.initialSql
          }
        ],
        activeTabId: id
      }));
    },
    []
  );

  const handleActivateTab = useCallback((id: string) => {
    setState((prev) => ({ ...prev, activeTabId: id }));
  }, []);

  const handleCloseTab = useCallback((id: string) => {
    setState((prev) => computeTableTabsAfterClose(prev, id));
  }, []);

  /** 关闭除指定标签外的所有标签（右键菜单） */
  const handleCloseOthers = useCallback((id: string) => {
    setState((prev) => ({ tabs: prev.tabs.filter((t) => t.id === id), activeTabId: id }));
  }, []);

  /** 关闭全部标签（右键菜单） */
  const handleCloseAll = useCallback(() => {
    setState({ tabs: [], activeTabId: null });
  }, []);

  return {
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    openConsoleTab,
    handleActivateTab,
    handleCloseTab,
    handleCloseOthers,
    handleCloseAll
  };
}
