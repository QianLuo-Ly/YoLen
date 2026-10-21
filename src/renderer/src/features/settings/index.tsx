import { lazy } from 'react';
import type { ModuleMeta } from '../types';
import {
  SettingsIcon,
  PaletteIcon,
  GlobeIcon,
  TextIcon,
  InfoIcon,
  ClockIcon,
  TrashIcon,
  DownloadIcon
} from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';

// 设置面板按需加载：进入对应设置页时才下载代码
const AppearanceSettings = lazy(() =>
  import('./components/AppearanceSettings').then((m) => ({ default: m.AppearanceSettings }))
);
const ProxySettings = lazy(() =>
  import('./components/ProxySettings').then((m) => ({ default: m.ProxySettings }))
);
const FontSettings = lazy(() =>
  import('./components/FontSettings').then((m) => ({ default: m.FontSettings }))
);
const DataCleanupSettings = lazy(() =>
  import('./components/DataCleanupSettings').then((m) => ({ default: m.DataCleanupSettings }))
);
const ConfigTransferSettings = lazy(() =>
  import('./components/ConfigTransferSettings').then((m) => ({ default: m.ConfigTransferSettings }))
);
const AboutSettings = lazy(() =>
  import('./components/AboutSettings').then((m) => ({ default: m.AboutSettings }))
);
const ChangelogView = lazy(() =>
  import('./components/ChangelogView').then((m) => ({ default: m.ChangelogView }))
);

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
      case 's-config-transfer':
        return <DownloadIcon size={22} />;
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
        return (
          <ViewSuspense>
            <AppearanceSettings />
          </ViewSuspense>
        );
      case 's-proxy':
        return (
          <ViewSuspense>
            <ProxySettings />
          </ViewSuspense>
        );
      case 's-font':
        return (
          <ViewSuspense>
            <FontSettings />
          </ViewSuspense>
        );
      case 's-data':
        return (
          <ViewSuspense>
            <DataCleanupSettings />
          </ViewSuspense>
        );
      case 's-config-transfer':
        return (
          <ViewSuspense>
            <ConfigTransferSettings />
          </ViewSuspense>
        );
      case 's-about':
        return (
          <ViewSuspense>
            <AboutSettings />
          </ViewSuspense>
        );
      case 's-changelog':
        return (
          <ViewSuspense>
            <ChangelogView />
          </ViewSuspense>
        );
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
      id: 's-config-transfer',
      name: '配置迁移',
      subtitle: '导出 / 导入配置',
      description:
        '把连接、API 请求与界面偏好导出为文件，或从 YoLen 配置 / ssh_config / Postman 集合导入。'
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
