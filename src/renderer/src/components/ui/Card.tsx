import type { ReactNode } from 'react';

interface CardProps {
  title?: string;
  children: ReactNode;
  /** 附加到根元素（设置页双栏布局用：span-all 让单卡横贯全部列） */
  className?: string;
}

/** 通用内容卡片：标题 + 主体 */
export function Card({ title, children, className }: CardProps) {
  return (
    <div className={className ? `module-card ${className}` : 'module-card'}>
      {title && <h2>{title}</h2>}
      {children}
    </div>
  );
}
