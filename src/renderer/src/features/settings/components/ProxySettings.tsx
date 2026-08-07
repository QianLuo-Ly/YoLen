import { SettingKeys } from '@shared/types';
import { useSettings } from '@/providers/SettingsProvider';
import { Switch } from '@/components/ui/Switch';
import { Card } from '@/components/ui/Card';
import { SettingsHeader } from './SettingsHeader';

/** 代理设置面板：HTTP 代理（统一配置，供终端 / API 请求出网） */
export function ProxySettings() {
  const { get, set } = useSettings();

  const enabled = get<boolean>(SettingKeys.PROXY_ENABLED, false);
  const host = get<string>(SettingKeys.PROXY_HOST, '');
  const port = get<number>(SettingKeys.PROXY_PORT, 1080);
  const username = get<string>(SettingKeys.PROXY_USERNAME, '');
  const password = get<string>(SettingKeys.PROXY_PASSWORD, '');

  return (
    <div className="settings-section">
      <SettingsHeader title="代理" description="配置网络代理，供终端与 API 请求出网使用" />

      <Card title="HTTP 代理">
        <div className="setting-row">
          <div className="setting-row-text">
            <span className="setting-row-title">启用代理</span>
            <span className="setting-row-desc">开启后，终端与 API 请求将通过代理出网</span>
          </div>
          <Switch
            checked={enabled}
            onChange={(v) => set(SettingKeys.PROXY_ENABLED, v)}
            ariaLabel="启用代理"
          />
        </div>

        <div className={`setting-fields${enabled ? '' : ' disabled'}`}>
          <label className="setting-field">
            <span className="setting-field-label">服务器地址</span>
            <input
              type="text"
              className="text-input"
              placeholder="127.0.0.1"
              value={host}
              disabled={!enabled}
              onChange={(e) => set(SettingKeys.PROXY_HOST, e.target.value)}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">端口</span>
            <input
              type="number"
              className="text-input"
              placeholder="1080"
              value={port}
              min={1}
              max={65535}
              disabled={!enabled}
              onChange={(e) => set(SettingKeys.PROXY_PORT, Number(e.target.value) || 0)}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">用户名（可选）</span>
            <input
              type="text"
              className="text-input"
              placeholder="username"
              value={username}
              disabled={!enabled}
              onChange={(e) => set(SettingKeys.PROXY_USERNAME, e.target.value)}
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">密码（可选）</span>
            <input
              type="password"
              className="text-input"
              placeholder="••••••••"
              value={password}
              disabled={!enabled}
              onChange={(e) => set(SettingKeys.PROXY_PASSWORD, e.target.value)}
            />
          </label>
        </div>
      </Card>

      <p className="settings-hint">代理配置已保存到本机。终端 / API 模块接入后将自动读取此配置。</p>
    </div>
  );
}
