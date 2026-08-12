import { Suspense, useEffect, useRef, useState, type CSSProperties } from 'react';
import TopNav from './app/TopNav';
import Sidebar from './app/Sidebar';
import { Toasts } from './components/ui/Toasts';
import { DriverDownloadModal } from './components/ui/DriverDownloadModal';
import ModuleContent from './app/ModuleContent';
import { MODULES } from './features';
import { showToast } from './utils/toast';
import { registerApiModuleLinks } from './features/api-client/link';
import { loadConnection } from './features/database/store';
import { persistLocal } from './utils/persist';
import {
  BG_CHANGED_EVENT,
  CONNECTION_DELETED_EVENT,
  LEAF_OPEN_EVENT,
  OPEN_API_REQUEST_EVENT,
  OPEN_SQL_CONSOLE_EVENT,
  TABLE_COMMENT_EVENT,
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

  // 跨模块联动注册：终端日志「复现为 API 请求」→ API 模块消费
  useEffect(() => registerApiModuleLinks(), []);

  // 启动静默检查更新：24h 内不重复请求；有新版本仅 toast 轻提示（不弹窗打扰）。
  // 网络失败静默（不记录时间，下次启动重试）；完整状态展示在「设置 → 关于」页
  useEffect(() => {
    const LAST_CHECK_KEY = 'yolen.lastUpdateCheckAt';
    const last = Number(localStorage.getItem(LAST_CHECK_KEY));
    if (Number.isFinite(last) && Date.now() - last < 24 * 60 * 60 * 1000) return;
    let cancelled = false;
    window.yolen
      .checkUpdate()
      .then((result) => {
        if (cancelled) return;
        localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
        if (result.ok && result.hasUpdate) {
          showToast(`发现新版本 v${result.latestVersion}，可在「设置 → 关于」中下载`);
        }
      })
      .catch(() => {
        // 检查失败静默降级：不提示、不记录时间，下次启动再试
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 内容区背景图片：启动时读取，设置页上传/移除后（BG_CHANGED_EVENT）刷新
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      window.yolen
        .getBackground()
        .then((url) => {
          if (!cancelled) setBgUrl(url);
        })
        .catch(() => {
          if (!cancelled) setBgUrl(null);
        });
    };
    refresh();
    window.addEventListener(BG_CHANGED_EVENT, refresh);
    return () => {
      cancelled = true;
      window.removeEventListener(BG_CHANGED_EVENT, refresh);
    };
  }, []);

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
  // 最新 tabs 引用：供事件监听器读取（避免 effect 重绑与闭包过期）
  const tabsRef = useRef<TableTab[]>([]);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // SQL 控制台：侧栏「控制台」按钮 → 新建控制台标签并激活（对齐 DataGrip Console）
  useEffect(() => {
    const onOpenConsole = (e: Event) => {
      const connId = (e as CustomEvent<string>).detail;
      if (!connId) return;
      setActiveModule('database');
      const id = `console|${crypto.randomUUID()}`;
      setTabs((prev) => [
        ...prev,
        {
          id,
          connId,
          database: '',
          schema: '',
          table: '',
          label: 'SQL 控制台',
          type: 'console'
        }
      ]);
      setActiveTabId(id);
    };
    window.addEventListener(OPEN_SQL_CONSOLE_EVENT, onOpenConsole);
    return () => window.removeEventListener(OPEN_SQL_CONSOLE_EVENT, onOpenConsole);
  }, []);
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

  const handleActivateTab = (id: string) => setActiveTabId(id);

  const handleCloseTab = (id: string) => {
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

  // ── 侧栏宽度：可拖动调整（本地持久化） ──
  const SIDEBAR_W_KEY = 'yolen.sidebarWidth';
  const DEFAULT_SIDEBAR_W = 300;
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(SIDEBAR_W_KEY));
    const width =
      Number.isFinite(saved) && saved >= 160 && saved <= 560 ? saved : DEFAULT_SIDEBAR_W;
    // 旧版默认 240 升级为新默认 300（用户未自定义时也能享受更宽的侧栏）
    return width === 240 ? DEFAULT_SIDEBAR_W : width;
  });
  const sidebarWidthRef = useRef(sidebarWidth);
  // 渲染后同步 ref（供拖拽期间读取最新宽度；渲染期直接赋值会被 react-compiler 禁止）
  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth;
  }, [sidebarWidth]);

  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidthRef.current;
    document.body.classList.add('resizing');
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(560, Math.max(160, startW + (ev.clientX - startX)));
      // 同步写 ref：mouseup 立即保存时能读到最新值（useEffect 同步有渲染时序滞后）
      sidebarWidthRef.current = next;
      setSidebarWidth(next);
    };
    const onUp = () => {
      document.body.classList.remove('resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      persistLocal(SIDEBAR_W_KEY, String(sidebarWidthRef.current));
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const active = MODULES.find((m) => m.key === activeModule) ?? MODULES[0];
  const activeItems = useModuleItems(active);
  const selectedItem: ModuleItem | null = activeItems.find((i) => i.id === selectedId) ?? null;

  const handleModuleSelect = (key: ModuleKey) => {
    setActiveModule(key);
    setNewDialogOpen(false);
    // 切换模块时保留已打开的表标签（切回数据库模块时数据视图还在）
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
    <div className="app" style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}>
      {/* 自定义标题栏：拖拽移动窗口，右侧为系统窗口按钮 overlay */}
      <div className="titlebar">
        <div className="titlebar-brand">
          <img src={appIcon} alt="YoLen" className="titlebar-logo" />
          <span>YoLen</span>
        </div>
      </div>
      {/* 顶部导航：模块切换 + 连接状态（替代 ActivityBar / StatusBar） */}
      <TopNav active={activeModule} onSelect={handleModuleSelect} />
      <div className="app-body">
        <Sidebar
          module={active}
          items={activeItems}
          selectedId={selectedId}
          onSelect={handleItemSelect}
          onNew={handleNew}
        />
        {/* 侧栏拖动分隔条 */}
        <div
          className="sidebar-resizer"
          onMouseDown={startSidebarResize}
          title="拖动调整侧栏宽度"
        />
        <main className="content">
          {/* 内容区背景图：极低透明度，仅作氛围点缀，不干扰阅读与操作 */}
          {bgUrl && (
            <div
              className="content-bg"
              style={{ backgroundImage: `url("${bgUrl}")` }}
              aria-hidden="true"
            />
          )}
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
      </div>
      {/* 新建对话框：模块组件为懒加载，挂起时静默等待（不闪空白弹窗） */}
      {active.NewDialog && newDialogOpen && (
        <Suspense fallback={null}>
          <active.NewDialog onClose={handleDialogClose} />
        </Suspense>
      )}
      <Toasts />
      <DriverDownloadModal />
    </div>
  );
}
