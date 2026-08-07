import type { ThemeMode } from '@shared/types';
import { useTheme } from '@/providers/ThemeProvider';
import { SettingsHeader } from './SettingsHeader';

interface ThemeOption {
  mode: ThemeMode;
  label: string;
  description: string;
}

const THEME_OPTIONS: ThemeOption[] = [
  { mode: 'light', label: '浅色', description: '明亮界面，适合日间使用' },
  { mode: 'dark', label: '深色', description: '暗色界面，适合夜间与专注' },
  { mode: 'system', label: '跟随系统', description: '自动匹配操作系统外观' }
];

const ACCENT_PRESETS = [
  { color: '#38bdf8', name: '冰蓝' },
  { color: '#2dd4bf', name: '青绿' },
  { color: '#4ade80', name: '草绿' },
  { color: '#a3e635', name: '青柠' },
  { color: '#facc15', name: '明黄' },
  { color: '#fb923c', name: '活力橙' },
  { color: '#f87171', name: '珊瑚红' },
  { color: '#f472b6', name: '樱花粉' },
  { color: '#a78bfa', name: '紫罗兰' },
  { color: '#818cf8', name: '靛蓝' }
] as const;

/** 外观设置面板：主题模式 + 强调色 */
export function AppearanceSettings() {
  const { mode, setMode, accent, setAccent } = useTheme();

  return (
    <div className="settings-section">
      <SettingsHeader title="外观" description="调整应用的主题外观" />

      <div className="settings-card">
        <h2>主题</h2>
        <div className="theme-options" role="radiogroup" aria-label="主题模式">
          {THEME_OPTIONS.map((opt) => {
            const active = mode === opt.mode;
            return (
              <button
                key={opt.mode}
                role="radio"
                aria-checked={active}
                className={`theme-option${active ? ' active' : ''}`}
                onClick={() => setMode(opt.mode)}
              >
                <span className={`theme-swatch ${opt.mode}`} />
                <span className="theme-option-text">
                  <span className="theme-option-label">{opt.label}</span>
                  <span className="theme-option-desc">{opt.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-card">
        <h2>强调色</h2>
        <p className="settings-desc">选择主强调色，整套界面（高亮、状态栏、选中态）自动跟随。</p>
        <div className="accent-presets" role="radiogroup" aria-label="强调色">
          {ACCENT_PRESETS.map((p) => {
            const active = accent === p.color;
            return (
              <button
                key={p.color}
                role="radio"
                aria-checked={active}
                title={p.name}
                className={`accent-swatch${active ? ' active' : ''}`}
                style={{ background: p.color }}
                onClick={() => setAccent(p.color)}
              />
            );
          })}
        </div>
        <label className="accent-custom">
          <span className="accent-custom-label">自定义</span>
          <input
            type="color"
            value={accent}
            onChange={(e) => setAccent(e.target.value)}
            aria-label="自定义强调色"
          />
          <span className="accent-custom-value">{accent}</span>
        </label>
      </div>

      <p className="settings-hint">
        选择「跟随系统」时，切换操作系统外观将自动生效；强调色偏好会保存在本机。
      </p>
    </div>
  );
}
