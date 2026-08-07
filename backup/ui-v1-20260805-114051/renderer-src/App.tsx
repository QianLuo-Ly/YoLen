import { useEffect, useState } from 'react';
import ActivityBar from './app/ActivityBar';
import Sidebar from './app/Sidebar';
import StatusBar from './app/StatusBar';
import ModuleContent from './app/ModuleContent';
import { MODULES } from './features';
import {
  LEAF_OPEN_EVENT,
  OPEN_API_REQUEST_EVENT,
  parseTableTab,
  type TableTab
} from './features/types';
import { useModuleItems } from './hooks/useModuleItems';
import type { ModuleKey, ModuleItem } from '@shared/types';
import appIcon from '@/assets/icon.png';

export default function App() {
  const [activeModule, setActiveModule] = useState<ModuleKey>('terminal');
  const [selectedId, setSelectedId] = useState<string | null>(MODULES[0].items[0]?.id ?? null);
  const [newDialogOpen, setNewDialogOpen] = useState(false);

  // 跨模块联动：数据库选中行 → 生成 API 请求 → 切换 API 模块并选中
  useEffect(() => {
    const onOpenApi = (e: Event) => {
      const requestId = (e as CustomEvent<string>).detail;
      if (!requestId) return;
      setActiveModule('api');
      setSelectedId(requestId);
    };
    window.addEventListener(OPEN_API_REQUEST_EVENT, onOpenApi);
    return () => window.removeEventListener(OPEN_API_REQUEST_EVENT, onOpenApi);
  }, []);

  // 多表标签页：双击表 → 加入顶部标签栏并激活
  const [tabs, setTabs] = useState<TableTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  useEffect(() => {
    const onLeafOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      const parsed = id ? parseTableTab(id) : null;
      if (!parsed) return;
      setTabs((prev) =>
        prev.some((t) => t.id === id) ? prev : [...prev, { id, ...parsed, label: parsed.table }]
      );
      setActiveTabId(id);
    };
    window.addEventListener(LEAF_OPEN_EVENT, onLeafOpen);
    return () => window.removeEventListener(LEAF_OPEN_EVENT, onLeafOpen);
  }, []);

  const handleActivateTab = (id: string) => setActiveTabId(id);

  const handleCloseTab = (id: string) => {
    setTabs((prev) => prev.filter((t) => t.id !== id));
    setActiveTabId((cur) => {
      if (cur !== id) return cur;
      const idx = tabs.findIndex((t) => t.id === id);
      const next = tabs[idx - 1] ?? tabs[idx + 1];
      return next ? next.id : null;
    });
  };

  /** 关闭除指定标签外的所有标签（右键菜单） */
  const handleCloseOthers = (id: string) => {
    setTabs((prev) => prev.filter((t) => t.id === id));
    setActiveTabId(id);
  };

  /** 关闭全部标签（右键菜单） */
  const handleCloseAll = () => {
    setTabs([]);
    setActiveTabId(null);
  };

  const active = MODULES.find((m) => m.key === activeModule) ?? MODULES[0];
  const activeItems = useModuleItems(active);
  const selectedItem: ModuleItem | null = activeItems.find((i) => i.id === selectedId) ?? null;

  const handleModuleSelect = (key: ModuleKey) => {
    setActiveModule(key);
    setNewDialogOpen(false);
    // 切换模块时清空多表标签页（表数据视图跟随当前模块，避免残留）
    setTabs([]);
    setActiveTabId(null);
    // 切换模块时，默认选中该模块的第一个条目
    const mod = MODULES.find((m) => m.key === key);
    const firstId = mod?.getDynamicItems?.()?.[0]?.id ?? mod?.items[0]?.id ?? null;
    setSelectedId(firstId);
  };

  const handleItemSelect = (id: string) => {
    setSelectedId(id);
  };

  const handleNew = () => {
    // 模块提供新建对话框时打开弹窗，否则走 onNew 直接创建
    if (active.NewDialog) {
      setNewDialogOpen(true);
    } else {
      const newId = active.onNew?.();
      setSelectedId(newId ?? null);
    }
  };

  const handleDialogClose = (id?: string) => {
    setNewDialogOpen(false);
    if (id) setSelectedId(id);
  };

  return (
    <div className="app">
      {/* 自定义标题栏：拖拽移动窗口，右侧为系统窗口按钮 overlay */}
      <div className="titlebar">
        <div className="titlebar-brand">
          <img src={appIcon} alt="YoLen" className="titlebar-logo" />
          <span>YoLen</span>
        </div>
      </div>
      <ActivityBar active={activeModule} onSelect={handleModuleSelect} />
      <Sidebar
        module={active}
        items={activeItems}
        selectedId={selectedId}
        onSelect={handleItemSelect}
        onNew={handleNew}
      />
      <main className="content">
        <ModuleContent
          module={active}
          item={selectedItem}
          selectedId={selectedId}
          tabs={tabs}
          activeTabId={activeTabId}
          onActivateTab={handleActivateTab}
          onCloseTab={handleCloseTab}
          onCloseOthers={handleCloseOthers}
          onCloseAll={handleCloseAll}
        />
      </main>
      <StatusBar module={active} />
      {active.NewDialog && newDialogOpen && <active.NewDialog onClose={handleDialogClose} />}
    </div>
  );
}
