import type { ReactElement, ReactNode } from 'react';

export interface EmptyStateProps {
  icon?: ReactElement;
  title: string;
  description?: string;
  /** block=居中大块（模块级空页，默认）；hint=紧凑行内提示（列表/区域空状态） */
  variant?: 'block' | 'hint';
  /** hint 变体下追加的操作内容（如「+ 添加」按钮） */
  children?: ReactNode;
}

/**
 * 通用空状态：block 为居中图标+标题+说明（模块级）；
 * hint 为紧凑单行提示（列表空状态，复用 kv-empty 视觉）。
 */
export function EmptyState({
  icon,
  title,
  description,
  variant = 'block',
  children
}: EmptyStateProps) {
  if (variant === 'hint') {
    return (
      <div className="kv-empty">
        {title}
        {description && <div>{description}</div>}
        {children}
      </div>
    );
  }
  return (
    <div className="empty-state">
      {icon && <div className="empty-state-icon">{icon}</div>}
      <h2>{title}</h2>
      {description && <p>{description}</p>}
    </div>
  );
}
