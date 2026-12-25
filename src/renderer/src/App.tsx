import { Suspense, useEffect, useRef, useState, type CSSProperties } from 'react';
import TopNav from './app/TopNav';
import Sidebar from './app/Sidebar';
import { CommandPalette } from './app/CommandPalette';
import { buildCommandEntries } from './app/commandEntries';
import { Toasts } from './components/ui/Toasts';
import { DriverDownloadModal } from './components/ui/driver/DriverDownloadModal';
import { UpdateWaitModal } from './components/ui/UpdateWaitModal';
import { beginUpdateWait, cancelUpdateWait } from './utils/updateWaitStore';
import ModuleContent from './app/ModuleContent';
import { MODULES } from './features';
import { showToast } from './utils/toast';
import { registerApiModuleLinks } from './features/api-client/utils/link';
import { registerDatabaseModuleLinks } from './features/database/utils/link';
import { persistLocal } from './utils/persist';
import {
  BG_CHANGED_EVENT,
  OPEN_API_REQUEST_EVENT,
  OPEN_SETTINGS_ITEM_EVENT,
  OPEN_SQL_CONSOLE_EVENT,
  type OpenSqlConsolePayload
} from './features/types';
import { useModuleItems } from './hooks/useModuleItems';
import { useTableTabs } from './hooks/useTableTabs';
import { useSshTabs } from './hooks/useSshTabs';
import type { ModuleKey, ModuleItem } from '@shared/types';
import type { ModuleMeta } from './features/types';
import appIcon from '@/assets/icon.png';

/**
 * 模块首个「可打开」条目 id。
 *
 * 树形侧栏（连接分组）的顶层首项是分组容器（selectable:false），不能当选中项——
 * 选中它会让分组行出现选中高亮，终端还会拿分组 id 去开会话标签（开出一个
 * 「连接配置不存在」的空会话）。因此模块一旦声明了 firstSelectableId 就以它为准，
 * **即使返回 null（有分组但没有连接）也不能回退到首项**。
 */
function firstItemIdOf(mod: ModuleMeta | undefined): string | null {
  if (!mod) return null;
  if (mod.firstSelectableId) return mod.firstSelectableId();
  return mod.getDynamicItems?.()?.[0]?.id ?? mod.items[0]?.id ?? null;
}

export default function App() {
  const [activeModule, setActiveModule] = useState<ModuleKey>('terminal');
  const [selectedId, setSelectedId] = useState<string | null>(MODULES[0].items[0]?.id ?? null);
  const [newDialogOpen, setNewDialogOpen] = useState(false);
  /** 全局搜索面板（Ctrl+K / ⌘K） */
  const [paletteOpen, setPaletteOpen] = useState(false);

  // 跨模块联动注册：终端日志「复现为 API 请求」→ API 模块消费
  useEffect(() => registerApiModuleLinks(), []);

  // 跨模块联动注册：终端日志「用该值查库」→ 数据库模块消费（选连接 + 预填 SQL 的控制台）
  useEffect(() => registerDatabaseModuleLinks(), []);

  // 全局搜索唤起：Ctrl+K / ⌘K 开合（再按一次收起，符合命令面板的通用习惯）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      setPaletteOpen((open) => !open);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 启动自动更新：每次打开软件都查一次；有新版则弹绿色 toast + 侧栏底部状态栏提示
  // 后台下载进度，随后自动「下载 → 静默安装 → 重启」，全程无需用户点击。
  // 无更新 / 检查失败完全静默，完整状态与失败重试在「设置 → 关于」页。
  useEffect(() => {
    // 开发模式（vite dev server）不跑自动更新：否则每次启 dev 都会拉 90MB 安装包，
    // 且未打包时 app.getPath('exe') 指向 electron.exe，静默安装会把目录写错
    // （主进程另有 app.isPackaged 兜底）。仅生产构建环境执行。
    if (!import.meta.env.PROD) return;
    let cancelled = false;
    let unsubProgress: (() => void) | undefined;
    // 不做 24h 节流（需求：每次打开软件自动查一次）。React StrictMode 开发模式下
    // effect 双挂载时，首次 promise 会被 cancelled 丢弃、只有第二次生效，不会重复下载；
    // 主进程另有 downloading 标记兜底。
    void window.yolen
      .checkUpdate()
      .then((result) => {
        if (cancelled || !result.ok || !result.hasUpdate) return;
        // 领起下载会话：关于页已手动开始下载时返回 null，此时进度由那条链路继续驱动，
        // 不重复弹 toast、不复位状态栏，也不再调 downloadUpdate（主进程会 ok:false 早退）
        const session = beginUpdateWait(result.latestVersion);
        if (session === null) return;
        let toasted = false;
        const showBackgroundToast = () => {
          if (toasted || cancelled) return;
          toasted = true;
          showToast(`发现新版本 v${result.latestVersion}，正在后台下载…`);
        };
        // 绿色 toast 只在首个 downloading 进度事件（或 downloadUpdate 返回 ok:true）之后弹：
        // 查到新版不等于已开始下载，清单版本回退时只有 error 事件，先绿后红会自相矛盾
        unsubProgress = window.yolen.onUpdateDownloadProgress((p) => {
          if (p.status === 'downloading') showBackgroundToast();
        });
        // 失败提示统一由 onUpdateDownloadProgress 的 error/install-error 事件负责：
        // 主进程失败时既推事件又返回 ok:false，这里再弹一次会造成重复 toast。
        void window.yolen
          .downloadUpdate()
          .then((download) => {
            if (download.ok) showBackgroundToast();
            else cancelUpdateWait(session);
          })
          .catch(() => {
            // 仅兜底 IPC 本身 reject（此时主进程不会推事件）
            cancelUpdateWait(session);
            if (!cancelled) showToast('自动更新失败：无法启动下载', 'error');
          })
          .finally(() => {
            unsubProgress?.();
            unsubProgress = undefined;
          });
      })
      .catch(() => {
        // 检查失败静默降级：不提示，下次启动再试
      });
    return () => {
      cancelled = true;
      unsubProgress?.();
    };
  }, []);

  // 自动更新失败提示（下载 / 校验 / 安装各阶段）：安装阶段的遮罩负责过程展示
  // （UAC 提示在遮罩上，不再另弹 toast 叠加）；下载阶段由 toast + 侧栏状态栏提示，
  // 失败时状态栏收起，由本条可操作提示告知原因与重试入口。
  useEffect(() => {
    return window.yolen.onUpdateDownloadProgress((p) => {
      if (p.status === 'error' || p.status === 'install-error') {
        showToast(`自动更新失败：${p.error ?? '网络异常'}，可在「设置 → 关于」中重试`, 'error');
      }
    });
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

  // 跨模块联动：任意页面请求跳到指定设置项（驱动管理「无法连接 npm 源」→ 代理配置）
  useEffect(() => {
    const onOpenSettingsItem = (e: Event) => {
      const itemId = (e as CustomEvent<string>).detail;
      if (!itemId) return;
      // 直接落 state 而不复用 handleCommandNavigate：后者不是稳定引用，
      // 放进依赖会导致每次渲染重订阅（这里语义与「全局搜索跳转」一致）
      setActiveModule('settings');
      setNewDialogOpen(false);
      setSelectedId(itemId);
    };
    window.addEventListener(OPEN_SETTINGS_ITEM_EVENT, onOpenSettingsItem);
    return () => window.removeEventListener(OPEN_SETTINGS_ITEM_EVENT, onOpenSettingsItem);
  }, []);

  // 多表标签页：双击表 → 加入顶部标签栏并激活；连接删除/表注释等联动在 useTableTabs 内订阅
  const {
    tabs,
    activeTabId,
    openConsoleTab,
    handleActivateTab,
    handleCloseTab,
    handleCloseOthers,
    handleCloseAll
  } = useTableTabs();

  // 终端多会话标签页：点击侧栏连接 → 打开/激活标签；关闭标签 = 断开连接；切换标签复用主进程连接
  const {
    tabs: sshTabs,
    activeTabId: activeSshTabId,
    openSshTab,
    handleActivateTab: handleActivateSshTab,
    handleCloseTab: handleCloseSshTab,
    handleCloseOthers: handleCloseSshOthers,
    handleCloseAll: handleCloseSshAll
  } = useSshTabs();
  // 最新标签列表：供 handleModuleSelect 判断「终端是否已有打开的会话」（避免闭包过期）
  const sshTabsRef = useRef<string[]>([]);
  useEffect(() => {
    sshTabsRef.current = sshTabs;
  }, [sshTabs]);

  // SQL 控制台：侧栏「控制台」按钮 / 右键库节点 → 切换到数据库模块并新建控制台标签（对齐 DataGrip Console）
  useEffect(() => {
    const onOpenConsole = (e: Event) => {
      // 兼容旧载荷（纯 connId 字符串）；新载荷见 OpenSqlConsolePayload
      const detail = (e as CustomEvent<OpenSqlConsolePayload | string>).detail;
      const connId = typeof detail === 'string' ? detail : detail?.connId;
      if (!connId) return;
      setActiveModule('database');
      openConsoleTab(
        connId,
        typeof detail === 'string'
          ? undefined
          : { database: detail.database, schema: detail.schema, initialSql: detail.initialSql }
      );
    };
    window.addEventListener(OPEN_SQL_CONSOLE_EVENT, onOpenConsole);
    return () => window.removeEventListener(OPEN_SQL_CONSOLE_EVENT, onOpenConsole);
  }, [openConsoleTab]);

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
  /** 根节点 ref：拖拽期间直接写 CSS 变量，绕开 React 重渲染 */
  const appRef = useRef<HTMLDivElement | null>(null);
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
      // 拖拽期间直接改 CSS 变量，**不触发 setState**：
      // 每帧 setState 会让整棵 App（侧栏 + 当前模块内容）重渲染，长列表下拖拽明显掉帧；
      // 而这里需要的只是「一条 CSS 变量的值」，没有 React 需要知道的东西。
      appRef.current?.style.setProperty('--sidebar-w', `${next}px`);
    };
    const onUp = () => {
      document.body.classList.remove('resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      // 松手时才提交一次状态：把内联样式与 state 对齐（否则下次渲染会用旧宽度覆盖）
      setSidebarWidth(sidebarWidthRef.current);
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
    const firstId = firstItemIdOf(mod);
    // 终端：无已打开会话时自动打开第一个连接标签（与旧版「进入即显示首个连接」体验对齐）
    if (key === 'terminal' && sshTabsRef.current.length === 0 && firstId) {
      openSshTab(firstId);
    }
    setSelectedId(firstId);
  };

  const handleItemSelect = (id: string) => {
    setSelectedId(id);
    // 终端：点击侧栏连接 = 打开/激活该连接的会话标签（多会话）
    if (activeModule === 'terminal') openSshTab(id);
  };

  /**
   * 全局搜索跳转：与侧栏点击同语义，但模块与条目一次性给定，
   * 不能复用 handleModuleSelect / handleItemSelect —— 后者依赖 activeModule 的当前值（异步 state，跳转时尚未更新）。
   */
  const handleCommandNavigate = (key: ModuleKey, itemId?: string) => {
    setActiveModule(key);
    setNewDialogOpen(false);
    if (itemId) {
      setSelectedId(itemId);
      // 终端模块的条目即会话：选中同时打开/激活该连接标签
      if (key === 'terminal') openSshTab(itemId);
      return;
    }
    const mod = MODULES.find((m) => m.key === key);
    const firstId = firstItemIdOf(mod);
    // 终端：无已打开会话时自动打开首个连接（与侧栏切换行为一致）
    if (key === 'terminal' && sshTabsRef.current.length === 0 && firstId) openSshTab(firstId);
    setSelectedId(firstId);
  };

  /** 全局搜索激活已打开的表/控制台标签：先切到数据库模块再激活标签 */
  const handleCommandActivateTab = (tabId: string) => {
    setActiveModule('database');
    setNewDialogOpen(false);
    handleActivateTab(tabId);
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
    if (id) {
      setSelectedId(id);
      // 终端：新建/编辑连接保存后打开（或激活）其会话标签
      if (activeModule === 'terminal') openSshTab(id);
    }
  };

  return (
    <div
      ref={appRef}
      className="app"
      style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}
    >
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
          width={sidebarWidth}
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
            sshTabs={sshTabs}
            activeSshTabId={activeSshTabId}
            onActivateSshTab={handleActivateSshTab}
            onCloseSshTab={handleCloseSshTab}
            onCloseSshOthers={handleCloseSshOthers}
            onCloseSshAll={handleCloseSshAll}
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
      <UpdateWaitModal />
      {/* 全局搜索：仅在打开时挂载（组件内部状态天然随开关重置，条目在打开时取一次快照） */}
      {paletteOpen && (
        <CommandPalette
          getEntries={() =>
            buildCommandEntries({
              activeModule,
              onNavigate: handleCommandNavigate,
              onActivateTableTab: handleCommandActivateTab,
              tabs
            })
          }
          onClose={() => setPaletteOpen(false)}
        />
      )}
    </div>
  );
}
