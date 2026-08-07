import type { ReactNode } from 'react';

export type BadgeTone = 'online' | 'offline' | 'dev' | 'plain';

interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
}

/** 通用状态徽章 */
export function Badge({ tone = 'plain', children }: BadgeProps) {
  return <span className={`module-badge ${tone}`}>{children}</span>;
}
