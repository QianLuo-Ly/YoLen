import type { ThemeMode } from '@shared/types'

/** 主题偏好持久化键 */
export const THEME_STORAGE_KEY = 'yolen.theme'

/** 强调色持久化键（hex 值，如 #38bdf8） */
export const ACCENT_STORAGE_KEY = 'yolen.accent'

/** 默认强调色：冰蓝 */
export const DEFAULT_ACCENT = '#38bdf8'

export type ResolvedTheme = 'light' | 'dark'

/** 读取本地存储的主题偏好，非法值回退 'system' */
export function getStoredTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch {
    // localStorage 不可用时回退默认
  }
  return 'system'
}

/** 读取本地存储的强调色，非法值回退默认冰蓝 */
export function getStoredAccent(): string {
  try {
    const raw = localStorage.getItem(ACCENT_STORAGE_KEY)
    if (raw && /^#[0-9a-fA-F]{6}$/.test(raw)) return raw
  } catch {
    // localStorage 不可用时回退默认
  }
  return DEFAULT_ACCENT
}

/** 持久化强调色 */
export function setStoredAccent(color: string): void {
  try {
    localStorage.setItem(ACCENT_STORAGE_KEY, color)
  } catch {
    // 持久化失败不阻断
  }
}

/** 系统当前是否偏好暗色 */
export function getSystemDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

/** 将偏好模式解析为实际生效的主题 */
export function resolveTheme(mode: ThemeMode, systemDark = getSystemDark()): ResolvedTheme {
  if (mode === 'system') return systemDark ? 'dark' : 'light'
  return mode
}

/** 将实际主题应用到根元素（CSS 变量随 [data-theme] 切换） */
export function applyTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme
}

/** 将强调色应用到根元素（覆盖 --accent-base，衍生色随之联动） */
export function applyAccent(color: string): void {
  document.documentElement.style.setProperty('--accent-base', color)
}

/**
 * 应用初始主题与强调色。在 React 渲染前同步调用（main.tsx 顶部），
 * 避免首帧主题闪烁（不引入内联脚本，保住 CSP 安全策略）。
 */
export function applyInitialTheme(): void {
  applyTheme(resolveTheme(getStoredTheme()))
  applyAccent(getStoredAccent())
}
