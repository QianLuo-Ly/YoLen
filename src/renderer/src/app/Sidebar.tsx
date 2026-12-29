import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ModuleMeta } from '@/features';
import { SIDEBAR_RELOAD_EVENT, type ContextMenuItem } from './events';
import type { ModuleItem } from '@shared/types';
import { PlusIcon } from '@/components/icons';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { UpdateStatusBar } from '@/components/ui/UpdateStatusBar';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

interface Props {
  module: ModuleMeta;
  items: ModuleItem[];
  selectedId: string | null;
  /** 侧栏当前宽度（拖拽结束时提交）：头部按钮是否需要收起文字由它触发重算 */
  width: number;
  onSelect: (id: string) => void;
  onNew: () => void;
}

/** 右键菜单状态 */
interface CtxMenuState {
  item: ModuleItem;
  x: number;
  y: number;
}

interface TreeState {
  key: string;
  expanded: Set<string>;
  loaded: Record<string, ModuleItem[]>;
  loading: Set<string>;
}

function emptyTree(key: string, defaultExpanded: string[] = []): TreeState {
  return { key, expanded: new Set(defaultExpanded), loaded: {}, loading: new Set() };
}

/** 子节点是否全部为 hint（失败/未连接提示节点，id 以 hint| 开头）——不缓存，修复后可重试展开 */
function isHintOnly(children: ModuleItem[]): boolean {
  return children.length > 0 && children.every((c) => c.id.startsWith('hint|'));
}
/** 中间列：按当前模块展示已保存的连接 / 会话 / 设置项列表（支持树形展开、右键菜单） */
export default function Sidebar({ module, items, selectedId, width, onSelect, onNew }: Props) {
  // 每个模块独立的树状态（展开/加载缓存按模块保留，切换模块不丢失）
  // 进入模块时按 defaultExpandedIds 默认展开对应节点
  const defaultExpanded = module.defaultExpandedIds?.() ?? [];
  const [trees, setTrees] = useState<Record<string, TreeState>>(() => ({
    [module.key]: emptyTree(module.key, defaultExpanded)
  }));
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  const [ctxDialog, setCtxDialog] = useState<{ item: ModuleItem; dialogKey?: string } | null>(null);
  // 右键菜单项带 confirm 时由侧栏统一弹确认框，确认后才执行其 handler
  const [confirmAction, setConfirmAction] = useState<{
    config: NonNullable<ContextMenuItem['confirm']>;
    onSelect?: () => void;
  } | null>(null);
  // hint 子节点（连接失败/未连接提示）：不进 loaded 缓存（修复后可重试），但需单独保存才能渲染，
  // 否则展开失败的连接只有静默空白（曾致「连接失败」提示永不显示）
  const [hints, setHints] = useState<Record<string, ModuleItem[]>>({});

  const clearHint = useCallback((nodeId: string) => {
    setHints((prev) => {
      if (!prev[nodeId]) return prev;
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
  }, []);

  // 当前模块的树状态：首次进入时初始化（React 官方派生状态模式）
  const tree = trees[module.key] ?? emptyTree(module.key, defaultExpanded);
  if (!trees[module.key]) {
    setTrees((prev) =>
      prev[module.key] ? prev : { ...prev, [module.key]: emptyTree(module.key, defaultExpanded) }
    );
  }

  /** 更新当前模块的树状态（useCallback 稳定引用，供 effect 依赖使用） */
  const setTree = useCallback(
    (updater: (prev: TreeState) => TreeState) => {
      setTrees((prevTrees) => {
        const cur = prevTrees[module.key] ?? emptyTree(module.key);
        return { ...prevTrees, [module.key]: updater(cur) };
      });
    },
    [module.key]
  );

  // 子节点加载代际：按模块 + nodeId 记最新一次请求的序号，迟到响应据此丢弃。
  // 连续重载事件、折叠再展开都会产生并发请求，旧结果不能覆盖新缓存。
  const loadSeq = useRef<Record<string, number>>({});
  const seqKey = useCallback((nodeId: string) => `${module.key}|${nodeId}`, [module.key]);
  const nextLoadSeq = useCallback(
    (nodeId: string): number => {
      const seq = (loadSeq.current[seqKey(nodeId)] ?? 0) + 1;
      loadSeq.current[seqKey(nodeId)] = seq;
      return seq;
    },
    [seqKey]
  );
  const isLatestLoad = useCallback(
    (nodeId: string, seq: number): boolean => loadSeq.current[seqKey(nodeId)] === seq,
    [seqKey]
  );

  // 右键菜单关闭：点击任意处 / Esc
  useEffect(() => {
    if (!ctxMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    const onAnyClick = () => setCtxMenu(null);
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onAnyClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onAnyClick);
    };
  }, [ctxMenu]);

  const handleContextMenu = (item: ModuleItem, x: number, y: number) => {
    const entries = module.contextMenuItems?.(item);
    if (!entries?.length) {
      // 无操作节点（如「未分组」）：顺手关掉上一次的菜单，
      // 否则右键过去后旧菜单还挂在原地，看起来像「这个节点也有这些操作」
      setCtxMenu(null);
      return;
    }
    // 防出屏：菜单尺寸按约 160×（项数×30）估算，靠近右下角时向左/上回退
    const menuW = 160;
    const menuH = Math.max(40, entries.length * 30 + 12);
    const safeX = Math.min(x, window.innerWidth - menuW - 8);
    const safeY = Math.min(y, window.innerHeight - menuH - 8);
    setCtxMenu({ item, x: Math.max(4, safeX), y: Math.max(4, safeY) });
  };

  const handleCtxItem = (entry: ContextMenuItem) => {
    setCtxMenu(null);
    if (entry.kind === 'dialog' && ctxMenu) {
      setCtxDialog({ item: ctxMenu.item, dialogKey: entry.dialogKey });
      return;
    }
    if (entry.confirm) {
      setConfirmAction({ config: entry.confirm, onSelect: entry.onSelect });
      return;
    }
    entry.onSelect?.();
  };

  // 监听模块数据变更：重载指定节点子树并自动展开（如选定数据库后展示该库的表）
  useEffect(() => {
    const onReload = (e: Event) => {
      const nodeId = (e as CustomEvent<string | undefined>).detail;
      const loadChildren = module.loadChildren;
      if (!nodeId || !loadChildren) return;
      const seq = nextLoadSeq(nodeId);
      void (async () => {
        // 先清空该节点缓存并展开，避免展示旧数据（delete 而非置空数组：null 返回时回退静态 children）
        setTree((prev) => {
          const loaded = { ...prev.loaded };
          delete loaded[nodeId];
          return {
            ...prev,
            expanded: new Set(prev.expanded).add(nodeId),
            loaded
          };
        });
        try {
          const children = await loadChildren({ id: nodeId } as ModuleItem);
          // 代际已推进（新的重载/展开/折叠）：丢弃迟到响应，避免旧结果覆盖新缓存
          if (!isLatestLoad(nodeId, seq)) return;
          // null = 无需异步子节点（schema 等静态 children 节点），不写入缓存以免覆盖静态内容；
          // hint 节点不缓存：修复配置后重载节点可重新尝试（存入 hints 单独渲染）
          if (children !== null && !isHintOnly(children)) {
            clearHint(nodeId);
            setTree((prev) => ({
              ...prev,
              loaded: { ...prev.loaded, [nodeId]: children ?? [] }
            }));
          } else if (children !== null) {
            setHints((prev) => ({ ...prev, [nodeId]: children }));
          }
        } catch (e) {
          // 代际已推进说明新请求接管，旧异常不再提示
          if (!isLatestLoad(nodeId, seq)) return;
          showToast(`刷新失败：${messageOf(e)}`, 'error');
        }
      })();
    };
    window.addEventListener(SIDEBAR_RELOAD_EVENT, onReload);
    return () => window.removeEventListener(SIDEBAR_RELOAD_EVENT, onReload);
  }, [module.key, module.loadChildren, setTree, clearHint, nextLoadSeq, isLatestLoad]);

  const toggle = async (item: ModuleItem) => {
    if (tree.expanded.has(item.id)) {
      // 折叠即作废旧代际并清 loading：否则展开前的迟到响应还会写回缓存、清掉新请求的 loading
      nextLoadSeq(item.id);
      setTree((prev) => {
        const expanded = new Set(prev.expanded);
        expanded.delete(item.id);
        const loading = new Set(prev.loading);
        loading.delete(item.id);
        return { ...prev, expanded, loading };
      });
      clearHint(item.id);
      return;
    }

    setTree((prev) => ({ ...prev, expanded: new Set(prev.expanded).add(item.id) }));

    // 已有静态 children 的节点（schema）无需异步加载
    if (module.loadChildren && item.children === undefined && !tree.loaded[item.id]) {
      const seq = nextLoadSeq(item.id);
      setTree((prev) => ({ ...prev, loading: new Set(prev.loading).add(item.id) }));
      try {
        const children = await module.loadChildren(item);
        if (!isLatestLoad(item.id, seq)) return;
        // null = 无需异步子节点（schema 等静态 children 节点），不写入缓存以免覆盖静态内容；
        // hint 节点（失败/未连接提示）同样不缓存：修复配置后再次展开可重试（存入 hints 渲染）
        if (children !== null && !isHintOnly(children)) {
          clearHint(item.id);
          setTree((prev) => {
            const loading = new Set(prev.loading);
            loading.delete(item.id);
            return {
              ...prev,
              loaded: { ...prev.loaded, [item.id]: children ?? [] },
              loading
            };
          });
        } else {
          if (children !== null) setHints((prev) => ({ ...prev, [item.id]: children }));
          setTree((prev) => {
            const loading = new Set(prev.loading);
            loading.delete(item.id);
            return { ...prev, loading };
          });
        }
      } catch {
        if (!isLatestLoad(item.id, seq)) return;
        setTree((prev) => {
          const loading = new Set(prev.loading);
          loading.delete(item.id);
          return { ...prev, loading };
        });
      }
    }
  };

  const newLabel = module.newLabel ?? `新建${module.label}`;
  // 头部放不下两个带文字的按钮时，一起收成纯图标：临时挂 measuring 强制单行量「需求宽度」，
  // 再与可用宽度比较（不猜断点，也不按模块写死，按钮数量随选中项变化时同样成立）
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  // 每次渲染后量一次：切换模块、选中项增减按钮、拖拽结束（App 提交宽度后重渲染）都会走到这里。
  // 不用 ResizeObserver —— 拖拽期间只改 CSS 变量，松手才重渲染，量在这一刻已足够。
  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    el.classList.add('measuring');
    const need = el.scrollWidth;
    const have = el.clientWidth;
    el.classList.remove('measuring');
    setCompact(need > have + 1);
  }, [width, module.key, selectedId, compact]);

  return (
    <aside className={`sidebar${compact ? ' sidebar-compact' : ''}`}>
      <div className="sidebar-panel">
        <div className="sidebar-header" ref={headerRef}>
          <span className="sidebar-header-title">{module.label}</span>
          <div className="sidebar-header-actions">
            {/* 模块自定义头部操作（如数据库「重新连接」），与「+」贴靠 */}
            {module.key !== 'settings' && module.renderHeaderAction?.(selectedId)}
            {/* 设置是内置项，无「新建」语义，仅连接类模块显示新建按钮 */}
            {module.key !== 'settings' && (
              <button className="sidebar-action" title={newLabel} onClick={onNew}>
                <PlusIcon size={13} />
                <span className="sidebar-action-label">{newLabel}</span>
              </button>
            )}
          </div>
        </div>

        {module.renderSidebarExtra?.()}

        {items.length === 0 ? (
          <div className="sidebar-empty">
            <p>暂无{module.label}</p>
            <span>点击右上角「{newLabel}」</span>
          </div>
        ) : (
          <ul className="sidebar-list">
            {items.map((item) => (
              <SidebarNode
                key={item.id}
                item={item}
                depth={0}
                module={module}
                selectedId={selectedId}
                onSelect={onSelect}
                tree={tree}
                hints={hints}
                onToggle={toggle}
                onContextMenu={handleContextMenu}
                showAction
              />
            ))}
          </ul>
        )}
      </div>

      {/* 侧栏底部状态栏：后台下载更新时显示 VS Code 风格转圈与进度 */}
      <UpdateStatusBar />

      {/* 右键菜单 */}
      {ctxMenu && module.contextMenuItems && (
        <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
          {module.contextMenuItems(ctxMenu.item)?.map((entry) => (
            <button
              key={entry.label}
              className={`ctx-menu-item${entry.danger ? ' danger' : ''}${entry.disabled ? ' disabled' : ''}`}
              disabled={entry.disabled}
              onClick={() => handleCtxItem(entry)}
            >
              {entry.icon && <span className="ctx-menu-icon">{entry.icon}</span>}
              <span>{entry.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* 右键菜单 dialog 项弹窗（如编辑连接 / 新建数据库） */}
      {ctxDialog && module.renderContextDialog && (
        <div onClick={(e) => e.stopPropagation()}>
          {module.renderContextDialog(
            ctxDialog.item,
            () => setCtxDialog(null),
            ctxDialog.dialogKey
          )}
        </div>
      )}

      {/* 带 confirm 的菜单项：统一确认后再执行，避免删连接等危险操作一键生效 */}
      {confirmAction &&
        createPortal(
          <ConfirmActionModal
            title={confirmAction.config.title}
            message={confirmAction.config.message}
            onConfirm={async () => {
              // async 包裹：handler 同步抛错也会走 ConfirmActionModal 的错误展示
              confirmAction.onSelect?.();
              setConfirmAction(null);
            }}
            onClose={() => setConfirmAction(null)}
          />,
          document.body
        )}
    </aside>
  );
}

interface NodeProps {
  item: ModuleItem;
  depth: number;
  module: ModuleMeta;
  selectedId: string | null;
  onSelect: (id: string) => void;
  tree: TreeState;
  /** hint 子节点（连接失败/未连接提示，不进 loaded 缓存） */
  hints: Record<string, ModuleItem[]>;
  onToggle: (item: ModuleItem) => void;
  onContextMenu: (item: ModuleItem, x: number, y: number) => void;
  /** 仅一级条目渲染操作按钮（如「选择数据库」），树子节点不渲染 */
  showAction?: boolean;
}

/** 树形节点：展开箭头 + 条目（递归渲染子节点） */
function SidebarNode({
  item,
  depth,
  module,
  selectedId,
  onSelect,
  tree,
  hints,
  onToggle,
  onContextMenu,
  showAction = false
}: NodeProps) {
  // 叶子节点（selectable:false）双击检测：300ms 内再次点击同一节点视为双击
  const clickTimerRef = useRef<number | null>(null);
  const lastClickIdRef = useRef<string | null>(null);
  const hasArrow =
    item.expandable !== false && (item.children !== undefined || module.loadChildren !== undefined);
  const expanded = tree.expanded.has(item.id);
  // 静态 children（schema 节点等由加载器一次性下发）优先于异步缓存，避免旧缓存空数组覆盖；
  // hints 高于 loaded：重载后拿到「连接失败」提示时，不能再显示上一次成功加载的旧表列表
  const children = item.children ?? hints[item.id] ?? tree.loaded[item.id] ?? [];
  const isLoading = tree.loading.has(item.id);
  const active = selectedId === item.id;

  return (
    <>
      <li>
        <div
          className={`sidebar-row${active ? ' active' : ''}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          onContextMenu={(e) => {
            e.preventDefault();
            onContextMenu(item, e.clientX, e.clientY);
          }}
        >
          {hasArrow ? (
            <button
              className="sidebar-arrow"
              title={expanded ? '收起' : '展开'}
              onClick={() => onToggle(item)}
            >
              {isLoading ? '…' : expanded ? '▾' : '▸'}
            </button>
          ) : (
            <span className="sidebar-arrow-placeholder" />
          )}
          {/* 状态点 + 条目图标共存：有 renderItemIcon 的模块显示「状态点 + logo + 名称」，否则仅状态点 */}
          <span className={`sidebar-status ${item.status ?? 'plain'}`} />
          {module.renderItemIcon && (
            <span className="sidebar-item-icon">{module.renderItemIcon(item)}</span>
          )}
          <button
            className="sidebar-item-text-btn"
            onClick={() => {
              // 表等叶子节点：单击不选中；用计时检测双击（300ms 内再次点击同一节点 → 打开）
              if (item.selectable === false) {
                if (lastClickIdRef.current === item.id) {
                  if (clickTimerRef.current !== null) {
                    window.clearTimeout(clickTimerRef.current);
                    clickTimerRef.current = null;
                  }
                  lastClickIdRef.current = null;
                  // 双击：先选中（让内容区拿到表 id），再触发打开
                  onSelect(item.id);
                  module.onDoubleClick?.(item);
                } else {
                  lastClickIdRef.current = item.id;
                  clickTimerRef.current = window.setTimeout(() => {
                    clickTimerRef.current = null;
                    lastClickIdRef.current = null;
                  }, 300);
                }
                return;
              }
              // 再次点击已选中的条目（含双击的第二次点击）→ 触发模块双击行为（打开/自动连接）
              if (item.id === selectedId) {
                module.onDoubleClick?.(item);
              } else {
                onSelect(item.id);
              }
            }}
            onKeyDown={(e) => {
              // 键盘可达：叶子节点 Enter = 直接选中并打开（不等双击计时）
              if (e.key === 'Enter' && item.selectable === false) {
                e.preventDefault();
                if (clickTimerRef.current !== null) {
                  window.clearTimeout(clickTimerRef.current);
                  clickTimerRef.current = null;
                }
                lastClickIdRef.current = null;
                onSelect(item.id);
                module.onDoubleClick?.(item);
              }
              // 非叶子节点保持原生 Enter 触发 click（再点已选中 → 打开）
            }}
          >
            <span className="sidebar-item-line">
              {item.badge && (
                <span className={`method-tag method-${item.badge.toLowerCase()}`}>
                  {item.badge}
                </span>
              )}
              <span className="sidebar-item-name">{item.name}</span>
            </span>
            {item.subtitle && <span className="sidebar-item-subtitle">{item.subtitle}</span>}
          </button>
          {showAction && module.renderItemAction?.(item)}
        </div>
      </li>
      {expanded &&
        children.map((child) => (
          <SidebarNode
            key={child.id}
            item={child}
            depth={depth + 1}
            module={module}
            selectedId={selectedId}
            onSelect={onSelect}
            tree={tree}
            hints={hints}
            onToggle={onToggle}
            onContextMenu={onContextMenu}
            showAction={showAction}
          />
        ))}
    </>
  );
}
