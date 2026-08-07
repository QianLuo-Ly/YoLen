import type { ReactNode } from 'react';

interface CardProps {
  title?: string;
  children: ReactNode;
}

/** 通用内容卡片：标题 + 主体 */
export function Card({ title, children }: CardProps) {
  return (
    <div className="module-card">
      {title && <h2>{title}</h2>}
      {children}
    </div>
  );
}
