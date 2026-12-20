/** 主题偏好模式 */
export type ThemeMode = 'light' | 'dark' | 'system';

/** 生效主题（'system' 经系统偏好解析后的结果） */
export type ResolvedTheme = 'light' | 'dark';

/** Windows 系统窗口按钮 overlay 配色（color=按钮区背景，symbolColor=图标色） */
export interface TitleBarThemeColors {
  color: string;
  symbolColor: string;
}

/**
 * 标题栏 overlay 配色（单一事实源，主/渲染进程共用）。
 * 主进程建窗口时取初值 —— 那一刻渲染层还没起来，读不到 CSS 变量，
 * 只能由主进程从存储里读出主题偏好自行决定，否则浅色主题用户会看到
 * 标题栏深→浅跳色（渲染层起来前的几十~几百毫秒）。
 * 渲染层在主题切换后仍经 WINDOW_SET_TITLEBAR_THEME 同步覆盖。
 */
export const TITLEBAR_OVERLAY_COLORS: Record<ResolvedTheme, TitleBarThemeColors> = {
  dark: { color: '#202020', symbolColor: '#8b949e' },
  light: { color: '#f3f3f3', symbolColor: '#555555' }
};

/** 窗口底色（首帧前可见）：与 styles/variables.css 的 --bg-app 对齐，改主题色时同步 */
export const WINDOW_BACKGROUND_COLORS: Record<ResolvedTheme, string> = {
  dark: '#17171a',
  light: '#f6f6f4'
};

/** 更新安装遮罩窗口底色：与 styles/variables.css 的 --bg-card 对齐，改主题色时同步 */
export const OVERLAY_CARD_BACKGROUND_COLORS: Record<ResolvedTheme, string> = {
  dark: '#1e1e22',
  light: '#ffffff'
};
