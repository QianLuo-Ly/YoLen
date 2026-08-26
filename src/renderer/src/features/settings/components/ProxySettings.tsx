import { useEffect, useState } from 'react';
import { SettingKeys } from '@shared/types';
import { useSettings } from '@/providers/SettingsProvider';
import { Switch } from '@/components/ui/Switch';
import { FormField } from '@/components/ui/FormField';
import { Card } from '@/components/ui/Card';
import { EncryptionWarning } from '@/components/ui/EncryptionWarning';
import { SettingsHeader } from './SettingsHeader';

/** 代理设置面板：HTTP 代理（统一配置，供终端 / API 请求出网） */
export function ProxySettings() {
  const { get, set } = useSettings();

  const enabled = get<boolean>(SettingKeys.PROXY_ENABLED, false);
  const host = get<string>(SettingKeys.PROXY_HOST, '');
  const port = get<number>(SettingKeys.PROXY_PORT, 1080);
  const username = get<string>(SettingKeys.PROXY_USERNAME, '');
  const storedPassword = get<string>(SettingKeys.PROXY_PASSWORD, '');
  // 密码编辑态：存储为 enc: 密文，此处解密后显示明文供修改。
  // 惰性初始：旧版明文直接显示；密文先置空，解密完成后回填
  const [password, setPassword] = useState(storedPassword.startsWith('enc:') ? '' : storedPassword);

  // 密文解密回填（异步；旧版明文无需解密）
  useEffect(() => {
    if (!storedPassword.startsWith('enc:')) return;
    let cancelled = false;
    window.yolen
      .decryptSecret(SettingKeys.PROXY_PASSWORD, storedPassword)
      .then((plain) => {
        // 解密失败时主进程原样返回密文：仅回填成功解密的明文，避免密文再次被加密
        if (!cancelled && plain !== storedPassword) setPassword(plain);
      })
      .catch(() => {
        // 解密失败保留空值
      });
    return () => {
      cancelled = true;
    };
  }, [storedPassword]);

  /** 密码变更：加密后存储（safeStorage，与 API/连接密码策略一致，磁盘不落明文） */
  const handlePasswordChange = (value: string) => {
    setPassword(value);
    if (!value) {
      set(SettingKeys.PROXY_PASSWORD, '');
      return;
    }
    void window.yolen
      .encryptSecret(value)
      .then((cipher) => set(SettingKeys.PROXY_PASSWORD, cipher))
      .catch(() => set(SettingKeys.PROXY_PASSWORD, value));
  };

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
          <FormField label="服务器地址">
            <input
              type="text"
              className="text-input"
              placeholder="127.0.0.1"
              value={host}
              disabled={!enabled}
              onChange={(e) => set(SettingKeys.PROXY_HOST, e.target.value)}
            />
          </FormField>
          <FormField label="端口">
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
          </FormField>
          <FormField label="用户名（可选）">
            <input
              type="text"
              className="text-input"
              placeholder="username"
              value={username}
              disabled={!enabled}
              onChange={(e) => set(SettingKeys.PROXY_USERNAME, e.target.value)}
            />
          </FormField>
          <FormField label="密码（可选）">
            <input
              type="password"
              className="text-input"
              placeholder="••••••••"
              value={password}
              disabled={!enabled}
              onChange={(e) => handlePasswordChange(e.target.value)}
            />
          </FormField>
          {/* 系统安全存储不可用时提示明文落盘（safeStorage 不可用场景） */}
          <EncryptionWarning />
        </div>
      </Card>

      <p className="settings-hint">代理配置已保存到本机。终端 / API 模块接入后将自动读取此配置。</p>
    </div>
  );
}
