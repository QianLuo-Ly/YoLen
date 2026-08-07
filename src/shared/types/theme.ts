/** 主题偏好模式 */
export type ThemeMode = 'light' | 'dark' | 'system';

/** Windows 系统窗口按钮 overlay 配色（color=按钮区背景，symbolColor=图标色） */
export interface TitleBarThemeColors {
  color: string;
  symbolColor: string;
}
