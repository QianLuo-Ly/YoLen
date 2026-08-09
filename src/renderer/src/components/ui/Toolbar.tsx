import type { ComponentType, ReactNode } from 'react';

interface ToolbarButtonIconProps {
  size?: number;
  className?: string;
}

export interface ToolbarButtonProps {
  /** 图标组件（components/icons 中的组件，非 JSX 实例） */
  icon: ComponentType<ToolbarButtonIconProps>;
  /** 鼠标悬停提示文案 */
  title: string;
  /** 视觉变体：default 透明 / danger 危险 / accent 强调 / active 激活 */
  variant?: 'default' | 'danger' | 'accent' | 'active';
  disabled?: boolean;
  /** 图标右侧文字（渲染为 toolbar-btn-label，如 redis 的「元素」） */
  label?: string;
  /** 右上角计数徽标（渲染为 toolbar-badge，如 TableDataView 的待提交数） */
  badge?: ReactNode;
  /** 图标尺寸，默认 18（与数据库表数据视图基准一致） */
  iconSize?: number;
  /** 追加自定义类名 */
  className?: string;
  onClick?: () => void;
}

/**
 * 工具栏按钮：透明图标按钮，尺寸/间距由 Toolbar 容器统一决定。
 * 图标尺寸默认 18，避免各模块手写 14/15/18 造成的不一致。
 */
export function ToolbarButton({
  icon: Icon,
  title,
  variant = 'default',
  disabled,
  label,
  badge,
  iconSize = 18,
  className,
  onClick
}: ToolbarButtonProps) {
  return (
    <button
      className={['toolbar-btn', variant !== 'default' ? variant : '', className]
        .filter(Boolean)
        .join(' ')}
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={iconSize} />
      {label && <span className="toolbar-btn-label">{label}</span>}
      {badge != null && badge !== false && <span className="toolbar-badge">{badge}</span>}
    </button>
  );
}

/** 工具栏容器：单行紧凑（DataGrip 风格），背景与侧栏一致 */
export function Toolbar({ children }: { children: ReactNode }) {
  return <div className="table-toolbar">{children}</div>;
}

/** 工具栏按钮分组：组内按钮间距 4px */
export function ToolbarGroup({ children }: { children: ReactNode }) {
  return <div className="toolbar-group">{children}</div>;
}

/** 工具栏分组分隔竖线 */
export function ToolbarSep() {
  return <span className="toolbar-sep" />;
}

export interface ToolButtonProps {
  /** 图标组件（可选；纯文字按钮如 k8s「日志」可不传） */
  icon?: ComponentType<ToolbarButtonIconProps>;
  /** 鼠标悬停提示文案 */
  title: string;
  variant?: 'default' | 'danger';
  disabled?: boolean;
  /** 图标尺寸，默认 14（btn-tool 统一尺寸） */
  iconSize?: number;
  /** 追加自定义类名 */
  className?: string;
  onClick?: () => void;
  /** 文字标签 */
  children?: ReactNode;
}

/**
 * 工具按钮：带边框的「图标+文字」小按钮（request-tools / mq / k8s 页内工具行）。
 * 与 ToolbarButton 的透明图标按钮是两种视觉风格，结构统一在此组件。
 */
export function ToolButton({
  icon: Icon,
  title,
  variant = 'default',
  disabled,
  iconSize = 14,
  className,
  onClick,
  children
}: ToolButtonProps) {
  return (
    <button
      className={['btn-tool', variant !== 'default' ? variant : '', className]
        .filter(Boolean)
        .join(' ')}
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
    >
      {Icon && <Icon size={iconSize} />}
      {children}
    </button>
  );
}
