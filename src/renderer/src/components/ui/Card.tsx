import type { ReactNode } from 'react';

interface CardProps {
  title?: string;
  /** 追加到 .module-card 上的附加类（布局微调用，勿塞业务语义） */
  className?: string;
  children: ReactNode;
}

/** 通用内容卡片：标题 + 主体 */
export function Card({ title, className, children }: CardProps) {
  return (
    <div className={className ? `module-card ${className}` : 'module-card'}>
      {title && <h2>{title}</h2>}
      {children}
    </div>
  );
}
