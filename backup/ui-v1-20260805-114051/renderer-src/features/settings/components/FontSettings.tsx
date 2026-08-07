import { SettingKeys } from '@shared/types';
import { useSettings } from '@/providers/SettingsProvider';
import { Select, type SelectOption } from '@/components/ui/Select';
import { Card } from '@/components/ui/Card';
import { applyFontSettings, readMonoSetting, readUiSizeSetting } from '@/providers/font';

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

/** 字体与显示设置面板：UI 字号 + 等宽字体 */
export function FontSettings() {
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

  return (
    <div className="settings-section">
      <header className="settings-header">
        <h1>字体与显示</h1>
        <p>调整界面字号与代码字体</p>
      </header>

      <Card title="显示">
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
      </Card>

      <p className="settings-hint">字体偏好保存在本机，重启后保持。</p>
    </div>
  );
}
