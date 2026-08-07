import type { ApiAuth, ApiAuthType } from '@shared/types';
import { Select, type SelectOption } from '@/components/ui/Select';

interface Props {
  auth: ApiAuth;
  onChange: (auth: ApiAuth) => void;
}

const AUTH_OPTIONS: SelectOption[] = [
  { value: 'none', label: '无认证' },
  { value: 'basic', label: 'Basic 认证' },
  { value: 'bearer', label: 'Bearer Token' },
  { value: 'apikey', label: 'API Key' }
];

const ADD_TO_OPTIONS: SelectOption[] = [
  { value: 'header', label: '请求头 (Header)' },
  { value: 'query', label: '查询参数 (Query)' }
];

/**
 * 认证面板：Basic / Bearer Token / API Key 快捷配置。
 * 发送时由主进程注入 Authorization 头或查询参数；字段支持 {{key}} 环境变量。
 */
export function AuthPanel({ auth, onChange }: Props) {
  const setType = (type: string) => onChange({ ...auth, type: type as ApiAuthType });

  return (
    <div className="auth-panel">
      <label className="setting-field">
        <span className="setting-field-label">认证方式</span>
        <Select value={auth.type} onChange={setType} options={AUTH_OPTIONS} ariaLabel="认证方式" />
      </label>

      {auth.type === 'none' && (
        <p className="kv-empty">无需认证。选择上方认证方式后，发送时自动注入对应凭证。</p>
      )}

      {auth.type === 'basic' && (
        <div className="setting-field-row">
          <label className="setting-field">
            <span className="setting-field-label">用户名</span>
            <input
              className="text-input"
              value={auth.basic?.username ?? ''}
              placeholder="username"
              spellCheck={false}
              onChange={(e) =>
                onChange({
                  ...auth,
                  basic: { username: e.target.value, password: auth.basic?.password ?? '' }
                })
              }
            />
          </label>
          <label className="setting-field">
            <span className="setting-field-label">密码</span>
            <input
              className="text-input"
              type="password"
              value={auth.basic?.password ?? ''}
              placeholder="password"
              spellCheck={false}
              onChange={(e) =>
                onChange({
                  ...auth,
                  basic: { username: auth.basic?.username ?? '', password: e.target.value }
                })
              }
            />
          </label>
        </div>
      )}

      {auth.type === 'bearer' && (
        <label className="setting-field">
          <span className="setting-field-label">Token</span>
          <input
            className="text-input"
            value={auth.bearer?.token ?? ''}
            placeholder="粘贴 Token，发送时注入 Authorization: Bearer <token>"
            spellCheck={false}
            onChange={(e) =>
              onChange({ ...auth, bearer: { ...auth.bearer, token: e.target.value } })
            }
          />
        </label>
      )}

      {auth.type === 'apikey' && (
        <>
          <div className="setting-field-row">
            <label className="setting-field">
              <span className="setting-field-label">Key 名称</span>
              <input
                className="text-input"
                value={auth.apikey?.key ?? ''}
                placeholder="X-Api-Key"
                spellCheck={false}
                onChange={(e) =>
                  onChange({
                    ...auth,
                    apikey: {
                      key: e.target.value,
                      value: auth.apikey?.value ?? '',
                      addTo: auth.apikey?.addTo ?? 'header'
                    }
                  })
                }
              />
            </label>
            <label className="setting-field">
              <span className="setting-field-label">Key 值</span>
              <input
                className="text-input"
                value={auth.apikey?.value ?? ''}
                placeholder="api key 值"
                spellCheck={false}
                onChange={(e) =>
                  onChange({
                    ...auth,
                    apikey: {
                      key: auth.apikey?.key ?? '',
                      value: e.target.value,
                      addTo: auth.apikey?.addTo ?? 'header'
                    }
                  })
                }
              />
            </label>
          </div>
          <label className="setting-field">
            <span className="setting-field-label">注入位置</span>
            <Select
              value={auth.apikey?.addTo ?? 'header'}
              onChange={(v) =>
                onChange({
                  ...auth,
                  apikey: {
                    key: auth.apikey?.key ?? '',
                    value: auth.apikey?.value ?? '',
                    addTo: v as 'header' | 'query'
                  }
                })}
              options={ADD_TO_OPTIONS}
              ariaLabel="API Key 注入位置"
            />
          </label>
        </>
      )}
    </div>
  );
}
