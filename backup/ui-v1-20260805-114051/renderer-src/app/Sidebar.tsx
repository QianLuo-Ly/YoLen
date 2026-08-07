import { useEffect, useRef, useState } from 'react';
import type { ModuleMeta } from '@/features';
import { SIDEBAR_RELOAD_EVENT, type ContextMenuItem } from '@/features/types';
import type { ModuleItem } from '@shared/types';
import { PlusIcon } from '@/components/icons';

interface Props {
  module: ModuleMeta;
  items: ModuleItem[];
  selectedId: string | null;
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

function emptyTree(key: string): TreeState {
  return { key, expanded: new Set(), loaded: {}, loading: new Set() };
}

/** 中间列：按当前模块展示已保存的连接 / 会话 / 设置项列表（支持树形展开、右键菜单） */
export default function Sidebar({ module, items, selectedId, onSelect, onNew }: Props) {
  const [tree, setTree] = useState<TreeState>(() => emptyTree(module.key));
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  const [ctxDialog, setCtxDialog] = useState<ModuleItem | null>(null);

  // 模块切换时重置树状态（render 中更新，React 官方派生状态模式）
  if (tree.key !== module.key) {
    setTree(emptyTree(module.key));
  }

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
    if (!module.contextMenuItems?.(item)?.length) return;
    setCtxMenu({ item, x, y });
  };

  const handleCtxItem = (entry: ContextMenuItem) => {
    if (entry.kind === 'dialog' && ctxMenu) {
      setCtxDialog(ctxMenu.item);
      setCtxMenu(null);
      return;
    }
    entry.onSelect?.();
    setCtxMenu(null);
  };

  // 监听模块数据变更：重载指定节点子树并自动展开（如选定数据库后展示该库的表）
  useEffect(() => {
    const onReload = (e: Event) => {
      const nodeId = (e as CustomEvent<string | undefined>).detail;
      const loadChildren = module.loadChildren;
      if (!nodeId || !loadChildren) return;
      void (async () => {
        // 先清空该节点缓存并展开，避免展示旧数据
        setTree((prev) => ({
          ...prev,
          expanded: new Set(prev.expanded).add(nodeId),
          loaded: { ...prev.loaded, [nodeId]: [] }
        }));
        try {
          const children = await loadChildren({ id: nodeId } as ModuleItem);
          setTree((prev) => ({
            ...prev,
            loaded: { ...prev.loaded, [nodeId]: children ?? [] }
          }));
        } catch {
          // 加载失败保留空子树
        }
      })();
    };
    window.addEventListener(SIDEBAR_RELOAD_EVENT, onReload);
    return () => window.removeEventListener(SIDEBAR_RELOAD_EVENT, onReload);
  }, [module.key, module.loadChildren]);

  const toggle = async (item: ModuleItem) => {
    if (tree.expanded.has(item.id)) {
      setTree((prev) => {
        const expanded = new Set(prev.expanded);
        expanded.delete(item.id);
        return { ...prev, expanded };
      });
      return;
    }

    setTree((prev) => ({ ...prev, expanded: new Set(prev.expanded).add(item.id) }));

    if (module.loadChildren && !tree.loaded[item.id]) {
      setTree((prev) => ({ ...prev, loading: new Set(prev.loading).add(item.id) }));
      try {
        const children = await module.loadChildren(item);
        setTree((prev) => {
          const loading = new Set(prev.loading);
          loading.delete(item.id);
          return {
            ...prev,
            loaded: { ...prev.loaded, [item.id]: children ?? [] },
            loading
          };
        });
      } catch {
        setTree((prev) => {
          const loading = new Set(prev.loading);
          loading.delete(item.id);
          return { ...prev, loading };
        });
      }
    }
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span className="sidebar-header-title">{module.label}</span>
        {/* 设置是内置项，无「新建」语义，仅连接类模块显示 + 按钮 */}
        {module.key !== 'settings' && (
          <button className="sidebar-new" title={`新建${module.label}`} onClick={onNew}>
            <PlusIcon size={14} />
          </button>
        )}
      </div>

      {module.renderSidebarExtra?.()}

      {items.length === 0 ? (
        <div className="sidebar-empty">
          <p>暂无{module.label}</p>
          <span>点击右上角「+」新建</span>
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
              onToggle={toggle}
              onContextMenu={handleContextMenu}
              showAction
            />
          ))}
        </ul>
      )}

      {/* 右键菜单 */}
      {ctxMenu && module.contextMenuItems && (
        <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
          {module.contextMenuItems(ctxMenu.item)?.map((entry) => (
            <button
              key={entry.label}
              className={`ctx-menu-item${entry.danger ? ' danger' : ''}`}
              onClick={() => handleCtxItem(entry)}
            >
              {entry.label}
            </button>
          ))}
        </div>
      )}

      {/* 右键菜单 dialog 项弹窗（如编辑连接） */}
      {ctxDialog && module.renderContextDialog && (
        <div onClick={(e) => e.stopPropagation()}>
          {module.renderContextDialog(ctxDialog, () => setCtxDialog(null))}
        </div>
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
  const children = tree.loaded[item.id] ?? item.children ?? [];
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
          {module.renderItemIcon ? (
            <span className="sidebar-item-icon">{module.renderItemIcon(item)}</span>
          ) : (
            <span className={`sidebar-status ${item.status ?? 'plain'}`} />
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
          >
            <span className="sidebar-item-name">{item.name}</span>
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
            onToggle={onToggle}
            onContextMenu={onContextMenu}
          />
        ))}
    </>
  );
}
