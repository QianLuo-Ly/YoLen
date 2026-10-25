import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * 品牌类型选择下拉（数据库 / 消息队列共用）：
 * 当前类型显示 logo + 名称，点击展开全部类型（带 logo/描述）。
 * 各模块只提供 kinds 列表与图标渲染函数，交互与样式单一来源。
 */
export interface BrandKindOption<K extends string> {
  kind: K;
  label: string;
  description?: string;
  /** 徽标（如「开发中」） */
  badge?: string;
  /** 选项图标尺寸（默认 18） */
  iconSize?: number;
}

/** 分组网格菜单的组结构（groups 与 options 二选一：有 groups 按组分区渲染，否则平铺列表） */
export interface BrandKindGroup<K extends string> {
  label: string;
  options: BrandKindOption<K>[];
}

interface Props<K extends string> {
  value: K;
  options?: BrandKindOption<K>[];
  /** 分组网格模式：菜单按组分区，每组一行 3 个卡片（数据库类型用；卡片复用 kind-grid-item 样式） */
  groups?: BrandKindGroup<K>[];
  /** 渲染类型图标（kind → ReactNode） */
  renderIcon: (kind: K, size: number) => ReactNode;
  onChange: (kind: K) => void;
  /** 触发按钮图标尺寸（默认 20） */
  triggerIconSize?: number;
  /** 选项行额外类名（如 mq-kind-item） */
  itemExtraClass?: string;
  /** 是否展示描述文字（数据库类型有描述，MQ 无） */
  showDescription?: boolean;
  /** 菜单最大高度（px；缺省 196 ≈ 6 行。分组网格项多时调高，超出仍滚动） */
  menuMaxHeight?: number;
}

export function BrandKindSelect<K extends string>({
  value,
  options,
  groups,
  renderIcon,
  onChange,
  triggerIconSize = 20,
  itemExtraClass,
  showDescription = true,
  menuMaxHeight
}: Props<K>) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // 触发按钮显示当前类型：groups 模式从组内展平查找
  const allOptions = groups ? groups.flatMap((g) => g.options) : (options ?? []);
  const current = allOptions.find((o) => o.kind === value) ?? allOptions[0];

  // 点击外部 / Esc 关闭下拉。
  // 必须用 capture 阶段监听：Modal 容器（ui/Modal.tsx）会对弹窗内点击 stopPropagation，
  // bubble 阶段的 window 监听在弹窗里永远收不到事件（下拉收不起来的根因）；
  // capture 在事件到达 target 之前经过 window，任何下游 stopPropagation 都拦不住。
  // 组件自身区域（触发按钮 / 菜单）的点击用 contains 排除。
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && e.target instanceof Node && rootRef.current.contains(e.target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Esc 只收起下拉，不关闭所在弹窗：Modal 的 Esc 监听同为 window 冒泡且先注册，
      // 若让事件继续传播，会先把整个弹窗关掉（已填表单全丢），下拉自身的 setOpen 落在已卸载组件上。
      // capture 阶段 stopPropagation 可阻断后续捕获/冒泡（含 Modal 的冒泡监听）。
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('click', onDocClick, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('click', onDocClick, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <div className="kind-select" ref={rootRef}>
      <button
        className="kind-select-trigger"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="kind-select-icon">{renderIcon(value, triggerIconSize)}</span>
        <span className="kind-select-label">{current?.label ?? value}</span>
        {showDescription && current?.description && (
          <span className="kind-select-desc">{current.description}</span>
        )}
        <span className="kind-select-arrow">{open ? '▴' : '▾'}</span>
      </button>
      {open &&
        (groups ? (
          // 分组网格模式：组头标签 + 一行 4 个卡片（悬浮层不占布局空间，表单不被推挤）
          <div
            className="kind-select-menu"
            role="listbox"
            style={menuMaxHeight ? { maxHeight: menuMaxHeight } : undefined}
          >
            {groups.map((group) => (
              <div
                key={group.label}
                className="kind-select-grid-group"
                role="group"
                aria-label={group.label}
              >
                <div className="kind-select-grid-label">{group.label}</div>
                <div className="kind-select-grid">
                  {group.options.map((o) => (
                    <button
                      key={o.kind}
                      type="button"
                      role="option"
                      aria-selected={o.kind === value}
                      title={o.description}
                      className={`kind-grid-item${o.kind === value ? ' active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onChange(o.kind);
                        setOpen(false);
                      }}
                    >
                      <span className="kind-select-icon">{renderIcon(o.kind, 18)}</span>
                      <span className="kind-grid-label">{o.label}</span>
                      {o.badge && <span className="kind-select-badge">{o.badge}</span>}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div
            className="kind-select-menu"
            role="listbox"
            style={menuMaxHeight ? { maxHeight: menuMaxHeight } : undefined}
          >
            {(options ?? []).map((o) => (
              <button
                key={o.kind}
                role="option"
                aria-selected={o.kind === value}
                className={`kind-select-item${itemExtraClass ? ` ${itemExtraClass}` : ''}${o.kind === value ? ' active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(o.kind);
                  setOpen(false);
                }}
              >
                <span className="kind-select-icon">{renderIcon(o.kind, o.iconSize ?? 18)}</span>
                <span className="kind-select-item-label">
                  {o.label}
                  {o.badge && <span className="kind-select-badge">{o.badge}</span>}
                </span>
                {showDescription && o.description && (
                  <span className="kind-select-item-desc">{o.description}</span>
                )}
              </button>
            ))}
          </div>
        ))}
    </div>
  );
}
