/** 设置值的可选类型：布尔 / 字符串 / 数字 */
export type SettingValue = boolean | string | number;

/** 应用设置的存储键（带命名空间前缀，便于聚合存储） */
export const SettingKeys = {
  /** 代理：是否启用 */
  PROXY_ENABLED: 'proxy.enabled',
  PROXY_HOST: 'proxy.host',
  PROXY_PORT: 'proxy.port',
  PROXY_USERNAME: 'proxy.username',
  PROXY_PASSWORD: 'proxy.password',
  /** 字体与显示 */
  UI_FONT_SIZE: 'font.uiSize',
  MONO_FONT: 'font.mono'
} as const;

export type SettingKey = (typeof SettingKeys)[keyof typeof SettingKeys];
