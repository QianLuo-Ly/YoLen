import { useEffect, useState, type ChangeEvent } from 'react';
import type { ThemeMode } from '@shared/types';
import { SettingKeys } from '@shared/types';
import { useTheme } from '@/providers/ThemeProvider';
import { useSettings } from '@/providers/SettingsProvider';
import { Card } from '@/components/ui/Card';
import { Select, type SelectOption } from '@/components/ui/Select';
import { applyFontSettings, readMonoSetting, readUiSizeSetting } from '@/providers/font';
import { SettingsHeader } from './SettingsHeader';
import { BG_CHANGED_EVENT } from '@/features/types';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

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

/** 强调色预设：按色相环排列（红→橙→黄→绿→青→蓝→紫→粉），共 20 个、两行各 10 */
const ACCENT_PRESETS = [
  { color: '#f87171', name: '珊瑚红' },
  { color: '#fb7185', name: '玫瑰' },
  { color: '#f472b6', name: '樱花粉' },
  { color: '#e879f9', name: '品红' },
  { color: '#a78bfa', name: '紫罗兰' },
  { color: '#818cf8', name: '靛蓝' },
  { color: '#60a5fa', name: '天蓝' },
  { color: '#38bdf8', name: '冰蓝' },
  { color: '#22d3ee', name: '天青' },
  { color: '#2dd4bf', name: '青绿' },
  { color: '#34d399', name: '翡翠' },
  { color: '#4ade80', name: '草绿' },
  { color: '#84cc16', name: '藤绿' },
  { color: '#a3e635', name: '青柠' },
  { color: '#eab308', name: '金黄' },
  { color: '#facc15', name: '明黄' },
  { color: '#fbbf24', name: '琥珀' },
  { color: '#fb923c', name: '活力橙' },
  { color: '#f97316', name: '落日橙' },
  { color: '#94a3b8', name: '石墨' }
] as const;

const UI_SIZE_OPTIONS: SelectOption[] = ['12', '13', '14', '15', '16'].map((v) => ({
  value: v,
  label: `${v} px`
}));

const MONO_OPTIONS: SelectOption[] = [
  { value: 'system', label: '系统默认' },
  { value: 'Cascadia Code', label: 'Cascadia Code' },
  { value: 'Consolas', label: 'Consolas' },
  { value: 'Menlo', label: 'Menlo' },
  { value: 'JetBrains Mono', label: 'JetBrains Mono' }
];

/** 外观设置面板：主题模式 + 强调色 + 背景图片 + 字体（原「字体与显示」页并入） */
export function AppearanceSettings() {
  const { mode, setMode, accent, setAccent } = useTheme();
  const { get, set } = useSettings();

  const uiSize = get<number>(SettingKeys.UI_FONT_SIZE, readUiSizeSetting());
  const mono = get<string>(SettingKeys.MONO_FONT, readMonoSetting());

  const handleUiSize = (value: string) => {
    const size = Number(value);
    set(SettingKeys.UI_FONT_SIZE, size);
    applyFontSettings(size, mono);
  };

  const handleMono = (value: string) => {
    set(SettingKeys.MONO_FONT, value);
    applyFontSettings(uiSize, value);
  };

  // 内容区背景图片：启动读取当前背景，上传/移除后经 BG_CHANGED_EVENT 通知 App 刷新
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    window.yolen
      .getBackground()
      .then((url) => {
        if (!cancelled) setBgUrl(url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  /** 选择图片 → FileReader 转 dataURL → 主进程落盘（10MB 上限由主进程兜底校验） */
  const handleBgFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许重新选择同一文件
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      showToast('图片不能超过 10MB', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      void window.yolen
        .saveBackground(dataUrl)
        .then((url) => {
          setBgUrl(url);
          showToast('背景已更新');
          window.dispatchEvent(new CustomEvent(BG_CHANGED_EVENT));
        })
        .catch((err) => showToast(messageOf(err), 'error'));
    };
    reader.readAsDataURL(file);
  };

  /** 移除背景 */
  const handleBgRemove = async () => {
    try {
      await window.yolen.removeBackground();
      setBgUrl(null);
      showToast('已移除背景');
      window.dispatchEvent(new CustomEvent(BG_CHANGED_EVENT));
    } catch (err) {
      showToast(messageOf(err), 'error');
    }
  };

  return (
    <div className="settings-section appearance-section">
      <SettingsHeader title="外观" description="调整应用的主题外观" />

      {/* 两行两列：主题｜强调色、背景图片｜字体与显示（窄窗口退回单列） */}
      <div className="appearance-grid">
        <Card title="主题" className="appearance-card-theme">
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
        </Card>

        <Card title="强调色" className="appearance-card-accent">
          <p className="settings-desc">选择主强调色，整套界面（高亮、状态栏、选中态）自动跟随。</p>
          {/* 色块与「自定义」包成一组：卡片拉高后两者在剩余空间里均匀分布，不堆在顶部 */}
          <div className="accent-body">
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
            {/* 效果预览：全部用 --accent 上色，换色即时可见，同时把卡片下半部分填实 */}
            <div className="accent-preview" aria-hidden="true">
              <span className="accent-preview-btn">主按钮</span>
              <span className="accent-preview-btn accent-preview-btn--ghost">次按钮</span>
              <span className="accent-preview-tag">选中态</span>
              <span className="accent-preview-link">链接文本</span>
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
        </Card>

        <Card title="背景图片" className="appearance-card-bg">
          <p className="settings-desc">
            上传一张图片作为内容区背景。背景会以很暗的透明度叠加显示，仅作氛围点缀，不影响阅读与操作。
          </p>
          <div className="bg-preview">
            {bgUrl ? (
              <img className="bg-preview-img" src={bgUrl} alt="背景预览" />
            ) : (
              <span className="bg-preview-empty">未设置背景</span>
            )}
          </div>
          <div className="bg-actions">
            <label className="bg-upload-btn">
              选择图片
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                hidden
                onChange={handleBgFile}
              />
            </label>
            {bgUrl && (
              <button className="btn-cancel" onClick={handleBgRemove}>
                移除背景
              </button>
            )}
          </div>
        </Card>

        <Card title="字体与显示" className="appearance-card-center">
          <div className="font-rows">
            <div className="font-group">
              <div className="setting-row">
                <div className="setting-row-text">
                  <span className="setting-row-title">界面字号</span>
                  <span className="setting-row-desc">应用于侧栏、内容区与状态栏文字</span>
                </div>
                <Select
                  value={String(uiSize)}
                  onChange={handleUiSize}
                  options={UI_SIZE_OPTIONS}
                  ariaLabel="界面字号"
                />
              </div>
              {/* 用真实字号变量渲染，改字号即时可见 */}
              <div className="font-sample font-sample--ui">
                连接 · 查询 · 设置 · 消息队列
              </div>
            </div>

            <div className="font-group">
              <div className="setting-row">
                <div className="setting-row-text">
                  <span className="setting-row-title">等宽字体</span>
                  <span className="setting-row-desc">用于终端与代码/JSON 等内容的显示</span>
                </div>
                <Select
                  value={mono}
                  onChange={handleMono}
                  options={MONO_OPTIONS}
                  ariaLabel="等宽字体"
                />
              </div>
              <div className="font-sample font-sample--mono">
                {'const q = "SELECT * FROM users";'}
              </div>
            </div>
          </div>
        </Card>
      </div>

      <p className="settings-hint">
        选择「跟随系统」时，切换操作系统外观将自动生效；强调色与字体偏好均保存在本机，重启后保持。
      </p>
    </div>
  );
}
