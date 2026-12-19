import { Suspense, type ReactNode } from 'react';

/**
 * 懒加载视图统一 Suspense 边界：内容区占位（对齐 ModuleContent 既有样式）。
 * 模块级懒加载后，各模块 renderItem/renderSelected 返回的懒加载组件统一走此边界，
 * 避免每个模块重复实现 fallback。
 */
export function ViewSuspense({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="module-page module-page--full">
          <div className="module-loading">加载中…</div>
        </div>
      }
    >
      {children}
    </Suspense>
  );
}
