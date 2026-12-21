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
  MONO_FONT: 'font.mono',
  /**
   * 驱动下载源：'official'（默认，registry.npmjs.org）| 'mirror'（registry.npmmirror.com）。
   * 国内网络直连官方源普遍超时，改走镜像后检查/安装驱动即刻可用。
   */
  DRIVER_REGISTRY: 'drivers.registry'
} as const;

export type SettingKey = (typeof SettingKeys)[keyof typeof SettingKeys];

/**
 * 主进程键值存储的合法 key 白名单（单一事实源）。
 * 渲染层 persist.ts 的 FILE_KEYS 与主进程 store handler 共同引用此处，
 * 新增持久化键只需改这一处，避免两端手动同步遗漏导致静默写入失败。
 */
export const STORE_ALLOWED_KEYS = [
  'db.connections',
  'db.groups',
  'db.treeCache',
  'db.sqlHistory',
  'mq.connections',
  'mq.groups',
  'ssh.connections',
  'ssh.groups',
  'ssh.knownHosts',
  'api.requests',
  'api.history',
  'api.environments',
  'api.collections',
  'api.env',
  'api.activeEnv',
  'api.reqPanelHeight',
  'settings',
  'theme',
  'accent',
  'sidebarWidth',
  'lastUpdateCheckAt'
] as const;

/** 动态 key 前缀白名单（如列宽/列顺序记忆 db.colwidths.<connId>） */
export const STORE_ALLOWED_KEY_PREFIXES = [
  'db.colwidths.',
  'db.colorder.',
  // 端口转发规则按连接隔离（ssh.forwards.<connId>）：前缀在此登记后，
  // 渲染层 persistLocal 的双写路径才会把它镜像到 userData 文件，
  // 否则仅存 localStorage —— 换开发端口或打包后 origin 变化即读不到（丢规则）
  'ssh.forwards.'
] as const;
