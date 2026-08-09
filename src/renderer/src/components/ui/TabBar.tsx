import { useEffect, useState, type ReactNode } from 'react';

interface TabItem {
  id: string;
  label: string;
  /** 表名旁补充说明（如表注释），与表名隔开显示 */
  description?: string;
  /** 方括号标记（如连接名称），比小图标更直观地标识来源 */
  badge?: string;
  /** 标签左侧小图标（如数据库品牌 logo），用于区分来源 */
  icon?: ReactNode;
}

interface Props {
  tabs: TabItem[];
  activeId: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** 关闭除指定标签外的所有标签 */
  onCloseOthers?: (id: string) => void;
  /** 关闭全部标签 */
  onCloseAll?: () => void;
}

interface MenuState {
  x: number;
  y: number;
  tabId: string;
}

/** 顶部标签栏：已打开的叶子内容（如表数据）切换与关闭；右键弹出批量关闭菜单 */
export function TabBar({ tabs, activeId, onActivate, onClose, onCloseOthers, onCloseAll }: Props) {
  const [menu, setMenu] = useState<MenuState | null>(null);

  // 点击任意处 / 失焦时关闭右键菜单
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('contextmenu', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('contextmenu', close);
    };
  }, [menu]);

  const openMenu = (e: React.MouseEvent, tabId: string) => {
    e.preventDefault();
    e.stopPropagation();
    // 菜单高度约 3 项，防出屏：超出时上移
    const menuHeight = 3 * 34 + 10;
    const x = Math.min(e.clientX, window.innerWidth - 170);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight);
    setMenu({ x, y, tabId });
  };

  return (
    <div className="tab-bar">
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tab"
          tabIndex={0}
          aria-selected={tab.id === activeId}
          aria-label={tab.description ? `${tab.label} · ${tab.description}` : tab.label}
          className={`tab-item${tab.id === activeId ? ' active' : ''}`}
          onClick={() => onActivate(tab.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onActivate(tab.id);
            }
          }}
          onContextMenu={(e) => openMenu(e, tab.id)}
          title={tab.description ? `${tab.label} · ${tab.description}` : tab.label}
        >
          {tab.icon && <span className="tab-icon">{tab.icon}</span>}
          <span className="tab-label">{tab.label}</span>
          {tab.badge && <span className="tab-badge">[{tab.badge}]</span>}
          {tab.description && <span className="tab-desc">{tab.description}</span>}
          <button
            type="button"
            className="tab-close"
            aria-label={`关闭 ${tab.label}`}
            onClick={(e) => {
              e.stopPropagation();
              onClose(tab.id);
            }}
          >
            ×
          </button>
        </div>
      ))}

      {menu && (
        <div className="ctx-menu tab-ctx-menu" style={{ left: menu.x, top: menu.y }}>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onClose(menu.tabId);
              setMenu(null);
            }}
          >
            关闭
          </button>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onCloseOthers?.(menu.tabId);
              setMenu(null);
            }}
          >
            关闭其他
          </button>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onCloseAll?.();
              setMenu(null);
            }}
          >
            全部关闭
          </button>
        </div>
      )}
    </div>
  );
}
