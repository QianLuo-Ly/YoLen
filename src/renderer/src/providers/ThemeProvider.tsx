import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ThemeMode } from '@shared/types';
import { persistLocal } from '@/utils/persist';
import {
  THEME_STORAGE_KEY,
  applyAccent,
  applyTheme,
  getStoredAccent,
  getStoredTheme,
  getSystemDark,
  resolveTheme,
  setStoredAccent,
  type ResolvedTheme
} from './theme';

interface ThemeContextValue {
  /** 用户偏好的主题模式 */
  mode: ThemeMode;
  /** 实际生效的主题（system 模式已解析为具体值） */
  resolved: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
  /** 用户自定义的强调色（hex） */
  accent: string;
  setAccent: (color: string) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(getStoredTheme);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemDark);
  const [accent, setAccentState] = useState<string>(getStoredAccent);

  // 跟随系统：监听系统主题变化
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolved = useMemo(() => resolveTheme(mode, systemDark), [mode, systemDark]);

  // 生效主题变化时应用到根元素
  useEffect(() => {
    applyTheme(resolved);
  }, [resolved]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    persistLocal(THEME_STORAGE_KEY, next);
  }, []);

  // 强调色变化时应用到根元素并持久化
  const setAccent = useCallback((next: string) => {
    setAccentState(next);
    setStoredAccent(next);
  }, []);

  useEffect(() => {
    applyAccent(accent);
  }, [accent]);

  const value = useMemo(
    () => ({ mode, resolved, setMode, accent, setAccent }),
    [mode, resolved, setMode, accent, setAccent]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return ctx;
}
