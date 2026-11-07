import { lazy } from 'react';
import type { ModuleMeta } from '../types';
import {
  SettingsIcon,
  PaletteIcon,
  GlobeIcon,
  InfoIcon,
  RefreshIcon,
  DatabaseIcon,
  ClockIcon
} from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';

// 设置面板按需加载：进入对应设置页时才下载代码
const AppearanceSettings = lazy(() =>
  import('./components/AppearanceSettings').then((m) => ({ default: m.AppearanceSettings }))
);
const ProxySettings = lazy(() =>
  import('./components/ProxySettings').then((m) => ({ default: m.ProxySettings }))
);
const DataSettings = lazy(() =>
  import('./components/DataSettings').then((m) => ({ default: m.DataSettings }))
);
const DriverSettings = lazy(() =>
  import('./components/DriverSettings').then((m) => ({ default: m.DriverSettings }))
);
const AboutSettings = lazy(() =>
  import('./components/AboutSettings').then((m) => ({ default: m.AboutSettings }))
);
const ChangelogSettings = lazy(() =>
  import('./components/ChangelogView').then((m) => ({ default: m.ChangelogSettings }))
);

/**
 * 设置模块注册。
 * 设置项为应用内置固定条目（非实例），后续设置面板在 ./components 扩展。
 * 页面合并原则：内容量相近的偏好归到同一页（外观含字体、数据管理含迁移+清理、
 * 关于含更新日志），避免每个子页内容过少、宽窗口下大量留白。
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
      case 's-drivers':
        return <RefreshIcon size={22} />;
      case 's-data':
        return <DatabaseIcon size={22} />;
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
      case 's-drivers':
        return (
          <ViewSuspense>
            <DriverSettings />
          </ViewSuspense>
        );
      case 's-data':
        return (
          <ViewSuspense>
            <DataSettings />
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
            <ChangelogSettings />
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
      subtitle: '主题 / 强调色 / 字体',
      description: '调整应用外观：主题模式、强调色、内容区背景与字体。'
    },
    {
      id: 's-proxy',
      name: '代理',
      subtitle: '网络代理配置',
      description: '配置 HTTP / SOCKS 代理，用于终端与 API 请求的出网。'
    },
    {
      id: 's-drivers',
      name: '驱动管理',
      subtitle: '驱动下载与更新',
      description:
        '查看数据库 / 消息队列驱动的安装状态与版本，检查并更新到范围内最新版本（官方源 / 国内镜像可切换）。'
    },
    {
      id: 's-data',
      name: '数据管理',
      subtitle: '迁移 / 清理',
      description:
        '把连接、API 请求与界面偏好导出为文件或从文件导入；清除本地保存的连接、历史与缓存数据。'
    },
    {
      id: 's-about',
      name: '关于',
      subtitle: '版本 / 更新检查',
      description: 'YoLen 版本信息、更新检查与开源许可。'
    },
    {
      id: 's-changelog',
      name: '更新日志',
      subtitle: '版本记录',
      description: '查看 YoLen 各版本的更新记录（CHANGELOG.md）。'
    }
  ]
};
