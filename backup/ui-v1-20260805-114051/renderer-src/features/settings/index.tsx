import type { ModuleMeta } from '../types';
import { SettingsIcon } from '@/components/icons';
import { AppearanceSettings } from './components/AppearanceSettings';
import { ProxySettings } from './components/ProxySettings';
import { FontSettings } from './components/FontSettings';
import { AboutSettings } from './components/AboutSettings';
import { ChangelogView } from './components/ChangelogView';

/**
 * 设置模块注册。
 * 设置项为应用内置固定条目（非实例），后续设置面板在 ./components 扩展。
 */
export const settingsModule: ModuleMeta = {
  key: 'settings',
  label: '设置',
  description: '应用偏好设置',
  icon: <SettingsIcon />,
  renderItem: (item) => {
    switch (item.id) {
      case 's-appearance':
        return <AppearanceSettings />;
      case 's-proxy':
        return <ProxySettings />;
      case 's-font':
        return <FontSettings />;
      case 's-about':
        return <AboutSettings />;
      case 's-changelog':
        return <ChangelogView />;
      default:
        return null;
    }
  },
  items: [
    {
      id: 's-appearance',
      name: '外观',
      subtitle: '主题 / 字体 / 布局',
      description: '调整应用外观：主题模式、字体大小、界面密度。'
    },
    {
      id: 's-proxy',
      name: '代理',
      subtitle: '网络代理配置',
      description: '配置 HTTP / SOCKS 代理，用于终端与 API 请求的出网。'
    },
    {
      id: 's-font',
      name: '字体与显示',
      subtitle: '字号 / 等宽字体',
      description: '调整界面字号与代码字体。'
    },
    {
      id: 's-about',
      name: '关于',
      subtitle: '版本与更新',
      description: 'YoLen 版本信息、开源许可与更新检查。'
    },
    {
      id: 's-changelog',
      name: '更新日志',
      subtitle: '版本记录',
      description: '查看 YoLen 各版本的更新记录（CHANGELOG.md）。'
    }
  ],
  todo: ['主题外观', '代理配置', '字体与显示', '关于']
};
