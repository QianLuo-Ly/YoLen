import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { SettingKey, SettingValue } from '@shared/types';

/** 设置持久化键（单 key 聚合存储全部设置） */
const SETTINGS_STORAGE_KEY = 'yolen.settings';

/** 读取全部设置 */
export function getStoredSettings(): Record<string, SettingValue> {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as Record<string, SettingValue>;
  } catch {
    // 解析失败回退空对象
  }
  return {};
}

function persist(settings: Record<string, SettingValue>): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 持久化失败不阻断
  }
}

interface SettingsContextValue {
  /** 读取设置值，不存在时返回 fallback */
  get: <T extends SettingValue>(key: SettingKey, fallback: T) => T;
  /** 写入设置值并持久化 */
  set: (key: SettingKey, value: SettingValue) => void;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

/**
 * 全局设置存储：key-value + localStorage 持久化 + 类型安全。
 * 各设置面板通过 useSettings 读写，新增设置键在 shared/types/settings.ts 声明。
 */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Record<string, SettingValue>>(getStoredSettings);

  const set = useCallback((key: SettingKey, value: SettingValue) => {
    setSettings((prev) => {
      const next = { ...prev, [key]: value };
      persist(next);
      return next;
    });
  }, []);

  const get = useCallback(
    <T extends SettingValue>(key: SettingKey, fallback: T): T => {
      const value = settings[key];
      return value === undefined ? fallback : (value as T);
    },
    [settings]
  );

  const value = useMemo(() => ({ get, set }), [get, set]);

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings 必须在 SettingsProvider 内使用');
  return ctx;
}
