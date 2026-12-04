import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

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
  /** 折行上限（行数），默认 3；超出时回调 onOverflow 由调用方淘汰标签 */
  maxRows?: number;
  /** 新增标签导致折行超出行数上限时回调（每次只报一次，关掉一个后重新测量；变窄不触发） */
  onOverflow?: () => void;
  /** 排在最前的固定块（如连接徽章）：只占第一行开头，后续行让它留下的左侧空间照常排标签 */
  leading?: ReactNode;
}

interface MenuState {
  x: number;
  y: number;
  tabId: string;
}

/** 顶部标签栏：已打开的叶子内容（如表数据）切换与关闭；右键弹出批量关闭菜单。
 *  标签按宽度自动折行；新增标签导致超过 maxRows 行时淘汰最早打开的标签（见 maxRows / onOverflow）。 */
export function TabBar({
  tabs,
  activeId,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseAll,
  maxRows = 3,
  onOverflow,
  leading
}: Props) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  // 回调存 ref：调用方每次渲染都传新箭头函数，直接进依赖会让测量 effect 反复重跑
  const onOverflowRef = useRef(onOverflow);
  useEffect(() => {
    onOverflowRef.current = onOverflow;
  }, [onOverflow]);
  // 上一次渲染的标签数：只有「标签变多」才允许淘汰
  const prevLenRef = useRef(tabs.length);
  // 本轮新增标签是否还没淘汰到放得下（一次新增可能要多关几个才收敛）
  const evictingRef = useRef(false);

  // 折行上限判定：数实际渲染出的行数（同一行标签的 offsetTop 相同），超限就通知调用方
  // 淘汰一个标签。每次只淘汰一个 → tabs 变化 → 本 effect 重跑重新测量，逐次收敛；
  // 一次性算出「关几个」容易连刚进入可见范围的新标签一起误杀。
  //
  // 只在标签变多时淘汰：窗口/侧栏变窄同样会让行数超限，但那不该关掉正在用的标签
  // （SSH 会话被断、SQL 控制台草稿丢失）。变窄的情况交给 .tab-bar 的三行高度上限
  // + 纵向滚动兜底，用户自己关即可。
  useLayoutEffect(() => {
    const bar = barRef.current;
    const grew = tabs.length > prevLenRef.current;
    prevLenRef.current = tabs.length;
    if (grew) evictingRef.current = true;
    // tabs.length <= 1 是兜底：永远留一个，避免极端测量结果把标签关到空
    if (!bar || maxRows <= 0 || tabs.length <= 1 || !evictingRef.current) return;
    const rowTops = new Set<number>();
    bar.querySelectorAll<HTMLElement>('.tab-item').forEach((el) => rowTops.add(el.offsetTop));
    // 整块 display:none（跨模块保活的终端区块）时 offsetTop 全为 0 → 行数恒为 1，不会误判
    if (rowTops.size > maxRows) {
      onOverflowRef.current?.();
      return;
    }
    evictingRef.current = false;
  }, [tabs, maxRows]);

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
    <div className={`tab-bar${leading ? ' tab-bar--leading' : ''}`} ref={barRef}>
      {leading}
      {leading && <span className="tab-header-sep" aria-hidden="true" />}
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
