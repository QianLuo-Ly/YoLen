import { useEffect, useState } from 'react';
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

interface Props<K extends string> {
  value: K;
  options: BrandKindOption<K>[];
  /** 渲染类型图标（kind → ReactNode） */
  renderIcon: (kind: K, size: number) => ReactNode;
  onChange: (kind: K) => void;
  /** 触发按钮图标尺寸（默认 20） */
  triggerIconSize?: number;
  /** 选项行额外类名（如 mq-kind-item） */
  itemExtraClass?: string;
  /** 是否展示描述文字（数据库类型有描述，MQ 无） */
  showDescription?: boolean;
}

export function BrandKindSelect<K extends string>({
  value,
  options,
  renderIcon,
  onChange,
  triggerIconSize = 20,
  itemExtraClass,
  showDescription = true
}: Props<K>) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.kind === value) ?? options[0];

  // 点击外部 / Esc 关闭下拉
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="kind-select">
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
      {open && (
        <div className="kind-select-menu" role="listbox">
          {options.map((o) => (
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
      )}
    </div>
  );
}
