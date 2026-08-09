import type { ModuleMeta } from '../types';
import {
  SettingsIcon,
  PaletteIcon,
  GlobeIcon,
  TextIcon,
  InfoIcon,
  ClockIcon,
  TrashIcon
} from '@/components/icons';
import { AppearanceSettings } from './components/AppearanceSettings';
import { ProxySettings } from './components/ProxySettings';
import { FontSettings } from './components/FontSettings';
import { DataCleanupSettings } from './components/DataCleanupSettings';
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
  // 设置项条目图标：与其他模块条目（数据库/MQ 品牌 logo）同款左侧图标，一选项一图标
  renderItemIcon: (item) => {
    switch (item.id) {
      case 's-appearance':
        return <PaletteIcon size={22} />;
      case 's-proxy':
        return <GlobeIcon size={22} />;
      case 's-font':
        return <TextIcon size={22} />;
      case 's-data':
        return <TrashIcon size={22} />;
      case 's-about':
        return <InfoIcon size={22} />;
      case 's-changelog':
        return <ClockIcon size={22} />;
      default:
        return null;
    }
  },
  renderItem: (item) => {
    switch (item.id) {
      case 's-appearance':
        return <AppearanceSettings />;
      case 's-proxy':
        return <ProxySettings />;
      case 's-font':
        return <FontSettings />;
      case 's-data':
        return <DataCleanupSettings />;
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
      id: 's-data',
      name: '数据清理',
      subtitle: '清除本地缓存与数据',
      description: '清理本地保存的连接、历史与缓存数据（数据库 / API 等），清空后恢复初始状态。'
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
  ]
};
