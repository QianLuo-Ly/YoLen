import type { ApiAuth, ApiAuthType } from '@shared/types';
import { Select, type SelectOption } from '@/components/ui/Select';
import { EmptyState } from '@/components/ui/EmptyState';
import { FormField } from '@/components/ui/FormField';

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
      <FormField label="认证方式">
        <Select value={auth.type} onChange={setType} options={AUTH_OPTIONS} ariaLabel="认证方式" />
      </FormField>

      {auth.type === 'none' && (
        <EmptyState variant="hint" title="无需认证。选择上方认证方式后，发送时自动注入对应凭证。" />
      )}

      {auth.type === 'basic' && (
        <div className="setting-field-row">
          <FormField label="用户名">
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
          </FormField>
          <FormField label="密码">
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
          </FormField>
        </div>
      )}

      {auth.type === 'bearer' && (
        <FormField label="Token">
          <input
            className="text-input"
            value={auth.bearer?.token ?? ''}
            placeholder="粘贴 Token，发送时注入 Authorization: Bearer <token>"
            spellCheck={false}
            onChange={(e) =>
              onChange({ ...auth, bearer: { ...auth.bearer, token: e.target.value } })
            }
          />
        </FormField>
      )}

      {auth.type === 'apikey' && (
        <>
          <div className="setting-field-row">
            <FormField label="Key 名称">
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
            </FormField>
            <FormField label="Key 值">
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
            </FormField>
          </div>
          <FormField label="注入位置">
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
                })
              }
              options={ADD_TO_OPTIONS}
              ariaLabel="API Key 注入位置"
            />
          </FormField>
        </>
      )}
    </div>
  );
}
