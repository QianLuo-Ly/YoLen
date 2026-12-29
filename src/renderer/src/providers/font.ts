import { SettingKeys, type SettingValue } from '@shared/types';
import { getStoredSettings } from './SettingsProvider';

export const DEFAULT_UI_FONT_SIZE = 13;
export const DEFAULT_MONO_FONT = 'system';

/** 等宽字体名 → 完整 font-family stack（默认栈与 variables.css 的 --font-mono 初值保持一致） */
export const MONO_FONT_STACKS: Record<string, string> = {
  system: "'JetBrains Mono', 'Cascadia Code', 'Consolas', 'Menlo', monospace",
  'Cascadia Code': "'Cascadia Code', 'Consolas', monospace",
  Consolas: "'Consolas', 'Cascadia Code', monospace",
  Menlo: "'Menlo', 'Cascadia Code', monospace",
  'JetBrains Mono': "'JetBrains Mono', 'Cascadia Code', 'Consolas', monospace"
};

/** 应用字体设置到根元素（覆盖 CSS 变量） */
export function applyFontSettings(uiSize: number, monoName: string): void {
  const root = document.documentElement;
  root.style.setProperty('--font-ui-size', `${uiSize}px`);
  root.style.setProperty('--font-mono', MONO_FONT_STACKS[monoName] ?? MONO_FONT_STACKS.system);
}

/** 应用初始字体设置（React 渲染前调用，与主题同步） */
export function applyInitialFonts(): void {
  const settings = getStoredSettings();
  const uiSize = settings[SettingKeys.UI_FONT_SIZE];
  const mono = settings[SettingKeys.MONO_FONT];
  applyFontSettings(
    typeof uiSize === 'number' ? uiSize : DEFAULT_UI_FONT_SIZE,
    typeof mono === 'string' ? mono : DEFAULT_MONO_FONT
  );
}

export function readMonoSetting(): string {
  const settings = getStoredSettings();
  const mono = settings[SettingKeys.MONO_FONT] as SettingValue | undefined;
  return typeof mono === 'string' ? mono : DEFAULT_MONO_FONT;
}

export function readUiSizeSetting(): number {
  const settings = getStoredSettings();
  const size = settings[SettingKeys.UI_FONT_SIZE] as SettingValue | undefined;
  return typeof size === 'number' ? size : DEFAULT_UI_FONT_SIZE;
}
