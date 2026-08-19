import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CONNECTION_DELETED_EVENT,
  LEAF_OPEN_EVENT,
  TABLE_COMMENT_EVENT,
  parseTableTab,
  type TableTab
} from '@/features/types';
import { loadConnection } from '@/features/database/store';

/**
 * 多表标签页（顶部标签栏）状态与操作：双击表 → 加入标签并激活；
 * 连接删除 → 清理失效标签；表注释回传 → 更新标签标题。SQL 控制台标签由
 * openConsoleTab 创建（调用方负责切换模块）。
 */
export function useTableTabs() {
  const [tabs, setTabs] = useState<TableTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  // 最新 tabs 引用：供事件监听器读取（避免 effect 重绑与闭包过期）
  const tabsRef = useRef<TableTab[]>([]);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // 双击表（叶子节点）→ 打开表数据标签并激活
  useEffect(() => {
    const onLeafOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      const parsed = id ? parseTableTab(id) : null;
      if (!parsed) return;
      setTabs((prev) =>
        prev.some((t) => t.id === id)
          ? prev
          : [
              ...prev,
              { id, ...parsed, label: parsed.table, kind: loadConnection(parsed.connId)?.kind }
            ]
      );
      setActiveTabId(id);
    };
    window.addEventListener(LEAF_OPEN_EVENT, onLeafOpen);
    return () => window.removeEventListener(LEAF_OPEN_EVENT, onLeafOpen);
  }, []);

  // 连接被删除：清理指向该连接的表标签（避免渲染指向已删配置的失效视图）
  useEffect(() => {
    const onConnDeleted = (e: Event) => {
      const connId = (e as CustomEvent<string>).detail;
      if (!connId) return;
      setTabs((prev) => prev.filter((t) => t.connId !== connId));
      setActiveTabId((cur) => {
        const current = tabsRef.current.find((t) => t.id === cur);
        return current && current.connId === connId ? null : cur;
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
      setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, comment } : t)));
    };
    window.addEventListener(TABLE_COMMENT_EVENT, onComment);
    return () => window.removeEventListener(TABLE_COMMENT_EVENT, onComment);
  }, []);

  /** 新建 SQL 控制台标签并激活（调用方负责切换到数据库模块）。
   *  opts.database / opts.schema 为打开时绑定的库 / schema（右键库/schema 节点进入时携带），
   *  控制台内执行前会自动切换会话上下文到该库。 */
  const openConsoleTab = useCallback(
    (connId: string, opts?: { database?: string; schema?: string }) => {
      const id = `console|${crypto.randomUUID()}`;
      const database = opts?.database ?? '';
      const schema = opts?.schema ?? '';
      const bound = database ? (schema ? `${database}/${schema}` : database) : '';
      setTabs((prev) => [
        ...prev,
        {
          id,
          connId,
          database,
          schema,
          table: '',
          label: bound ? `SQL 控制台 · ${bound}` : 'SQL 控制台',
          type: 'console'
        }
      ]);
      setActiveTabId(id);
    },
    []
  );

  const handleActivateTab = useCallback((id: string) => setActiveTabId(id), []);

  const handleCloseTab = useCallback(
    (id: string) => {
      setTabs((prev) => {
        // updater 内计算下一个激活标签（闭包内读取最新 prev，避免同帧连关两个标签索引错位）
        const next = prev.filter((t) => t.id !== id);
        if (id === activeTabId) {
          const idx = prev.findIndex((t) => t.id === id);
          const neighbor = prev[idx - 1] ?? prev[idx + 1];
          setActiveTabId(next.length ? (neighbor?.id ?? next[next.length - 1].id) : null);
        }
        return next;
      });
    },
    [activeTabId]
  );

  /** 关闭除指定标签外的所有标签（右键菜单） */
  const handleCloseOthers = useCallback((id: string) => {
    setTabs((prev) => prev.filter((t) => t.id === id));
    setActiveTabId(id);
  }, []);

  /** 关闭全部标签（右键菜单） */
  const handleCloseAll = useCallback(() => {
    setTabs([]);
    setActiveTabId(null);
  }, []);

  return {
    tabs,
    activeTabId,
    openConsoleTab,
    handleActivateTab,
    handleCloseTab,
    handleCloseOthers,
    handleCloseAll
  };
}
