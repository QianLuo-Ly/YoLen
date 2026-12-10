import { describe, expect, it } from 'vitest';
import { SettingKeys } from '@shared/types/settings';
import { proxyUri, toProxyConfig, isValidProxyHost } from './proxy';

describe('proxyUri', () => {
  it('无凭据时原样返回代理地址', () => {
    expect(proxyUri({ url: 'http://127.0.0.1:8080', username: '', password: '' })).toBe(
      'http://127.0.0.1:8080'
    );
  });

  it('有凭据时注入 userinfo，并对特殊字符做百分号编码', () => {
    // 密码里的 @ : / 若不转义，会被解析成 host 的一部分，凭据直接失效
    expect(
      proxyUri({
        url: 'http://proxy.corp:3128',
        username: 'user@corp',
        password: 'p@ss:word/1'
      })
    ).toBe('http://user%40corp:p%40ss%3Aword%2F1@proxy.corp:3128');
  });

  it('仅用户名无密码时同样注入 userinfo', () => {
    expect(proxyUri({ url: 'http://proxy.corp:3128', username: 'user', password: '' })).toBe(
      'http://user:@proxy.corp:3128'
    );
  });
});

describe('toProxyConfig', () => {
  it('开关未显式开启时返回 null', () => {
    expect(toProxyConfig({})).toBeNull();
    expect(toProxyConfig({ [SettingKeys.PROXY_ENABLED]: false })).toBeNull();
    // 字符串 "true" / 真值都不算开启：配置必须由设置页写入，不接受形状猜测
    expect(toProxyConfig({ [SettingKeys.PROXY_ENABLED]: 'true' })).toBeNull();
  });

  it('host / port 不合法时返回 null', () => {
    const base = {
      [SettingKeys.PROXY_ENABLED]: true,
      [SettingKeys.PROXY_HOST]: 'proxy.corp'
    };
    expect(toProxyConfig(base)).toBeNull(); // 缺 port
    expect(toProxyConfig({ ...base, [SettingKeys.PROXY_PORT]: 0 })).toBeNull();
    expect(toProxyConfig({ ...base, [SettingKeys.PROXY_PORT]: 65536 })).toBeNull();
    expect(toProxyConfig({ ...base, [SettingKeys.PROXY_PORT]: Number.NaN })).toBeNull();
    // 含协议分隔符的 host 会被拼成错误的目标，必须拒绝
    expect(
      toProxyConfig({
        ...base,
        [SettingKeys.PROXY_HOST]: 'http://evil.example',
        [SettingKeys.PROXY_PORT]: 3128
      })
    ).toBeNull();
  });

  it('合法配置解析为 http://host:port', () => {
    expect(
      toProxyConfig({
        [SettingKeys.PROXY_ENABLED]: true,
        [SettingKeys.PROXY_HOST]: ' proxy.corp ',
        [SettingKeys.PROXY_PORT]: 3128,
        [SettingKeys.PROXY_USERNAME]: 'user'
      })
    ).toEqual({ url: 'http://proxy.corp:3128', username: 'user', password: '' });
  });

  it('端口兼容旧数据的数字字符串形式', () => {
    const config = toProxyConfig({
      [SettingKeys.PROXY_ENABLED]: true,
      [SettingKeys.PROXY_HOST]: 'proxy.corp',
      [SettingKeys.PROXY_PORT]: '3128'
    });
    expect(config?.url).toBe('http://proxy.corp:3128');
  });

  it('端口为小数时四舍五入取整（先 isFinite 再 round，防小数端口进 URL）', () => {
    const config = toProxyConfig({
      [SettingKeys.PROXY_ENABLED]: true,
      [SettingKeys.PROXY_HOST]: 'proxy.corp',
      [SettingKeys.PROXY_PORT]: 3128.7
    });
    expect(config?.url).toBe('http://proxy.corp:3129');
  });
});

describe('isValidProxyHost（端口必须是独立字段）', () => {
  it('域名 / IPv4 合法', () => {
    expect(isValidProxyHost('proxy.corp')).toBe(true);
    expect(isValidProxyHost('127.0.0.1')).toBe(true);
  });

  it('host:port 误填被拒绝（否则拼出 http://h:8080:8080，new URL 直接抛错）', () => {
    expect(isValidProxyHost('proxy.corp:8080')).toBe(false);
  });

  it('IPv6 字面量合法（方括号形式与多冒号简写都不误伤）', () => {
    expect(isValidProxyHost('[::1]')).toBe(true);
    expect(isValidProxyHost('fe80::1')).toBe(true);
  });

  it('非法字符 / 空值 / 超长一律拒绝', () => {
    expect(isValidProxyHost('')).toBe(false);
    expect(isValidProxyHost('http://proxy.corp')).toBe(false);
    expect(isValidProxyHost('a'.repeat(254))).toBe(false);
  });
});
