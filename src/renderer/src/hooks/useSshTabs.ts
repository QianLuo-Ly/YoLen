import { useCallback, useEffect, useRef, useState } from 'react';
import { loadSshConnection, subscribeSshConnections } from '@/features/terminal/store';

/** 终端多会话标签页状态（tabs = 已打开的连接 id 列表，activeId = 当前激活标签） */
export interface SshTabsState {
  tabs: string[];
  activeId: string | null;
}

/**
 * 纯函数：关闭某个标签后的标签状态。
 * 关闭非激活标签 → 激活标签不变；关闭激活标签 → 激活其左邻（无则右邻，再无可选则空）。
 */
export function computeTabsAfterClose(prev: SshTabsState, closingId: string): SshTabsState {
  const next = prev.tabs.filter((t) => t !== closingId);
  let activeId = prev.activeId;
  if (closingId === prev.activeId) {
    if (next.length === 0) {
      activeId = null;
    } else {
      const idx = prev.tabs.indexOf(closingId);
      // 先左邻后右邻（与 useTableTabs 的相邻策略一致），兜底最后一个
      activeId = prev.tabs[idx - 1] ?? prev.tabs[idx + 1] ?? next[next.length - 1];
    }
  }
  return { tabs: next, activeId };
}

/**
 * 终端多会话标签页（顶部标签栏）状态与操作：
 * 点击侧栏连接 → 打开/激活标签；关闭标签 = 断开该 SSH 连接（下次打开重新连接）；
 * 切换标签不卸载会话视图（CSS 隐藏保活 xterm 内容）；连接被删除 → 清理失效标签。
 * 主进程连接常驻（Map<connId, ActiveSsh>），切标签复用不重新握手。
 */
export function useSshTabs() {
  const [state, setState] = useState<SshTabsState>({ tabs: [], activeId: null });
  // 最新 tabs：供事件监听器 / 批量关闭时读取（避免闭包过期）
  const tabsRef = useRef<string[]>([]);
  useEffect(() => {
    tabsRef.current = state.tabs;
  }, [state.tabs]);

  // 连接配置被删除（侧栏右键「删除连接」）→ 清理指向已删配置的失效标签
  useEffect(() => {
    return subscribeSshConnections(() => {
      setState((prev) => {
        const next = prev.tabs.filter((id) => loadSshConnection(id));
        if (next.length === prev.tabs.length) return prev;
        const activeId = next.includes(prev.activeId ?? '')
          ? prev.activeId
          : (next[next.length - 1] ?? null);
        return { tabs: next, activeId };
      });
    });
  }, []);

  /** 打开（或激活已打开的）连接标签；重复打开同一连接只激活，不产生第二个标签 */
  const openSshTab = useCallback((connId: string) => {
    setState((prev) =>
      prev.tabs.includes(connId)
        ? { ...prev, activeId: connId }
        : { tabs: [...prev.tabs, connId], activeId: connId }
    );
  }, []);

  const handleActivateTab = useCallback((id: string) => {
    setState((prev) => ({ ...prev, activeId: id }));
  }, []);

  /** 关闭标签 = 结束会话：断开主进程连接（主进程销毁 client/shell，下次打开重新连接） */
  const handleCloseTab = useCallback((id: string) => {
    setState((prev) => computeTabsAfterClose(prev, id));
    void window.yolen.disconnectSsh(id).catch(() => {
      // 连接可能已断开，忽略
    });
  }, []);

  /** 关闭除指定标签外的所有标签（右键菜单）：其余连接一并断开 */
  const handleCloseOthers = useCallback((id: string) => {
    for (const other of tabsRef.current) {
      if (other !== id) {
        void window.yolen.disconnectSsh(other).catch(() => {
          // 连接可能已断开，忽略
        });
      }
    }
    setState({ tabs: [id], activeId: id });
  }, []);

  /** 关闭全部标签（右键菜单）：全部连接断开 */
  const handleCloseAll = useCallback(() => {
    for (const id of tabsRef.current) {
      void window.yolen.disconnectSsh(id).catch(() => {
        // 连接可能已断开，忽略
      });
    }
    setState({ tabs: [], activeId: null });
  }, []);

  return {
    tabs: state.tabs,
    activeTabId: state.activeId,
    openSshTab,
    handleActivateTab,
    handleCloseTab,
    handleCloseOthers,
    handleCloseAll
  };
}
