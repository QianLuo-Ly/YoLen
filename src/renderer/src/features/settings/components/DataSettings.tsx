import { SettingsHeader } from './SettingsHeader';
import { ConfigTransferSettings } from './ConfigTransferSettings';
import { DataCleanupSettings } from './DataCleanupSettings';

/**
 * 数据管理页（原「配置迁移」+「数据清理」合并）：
 * 导出 / 导入配置在前，清除本地数据在后。
 * 版面：6 列网格——首行「导出｜导入」各半宽，次行「连接数据｜历史缓存｜界面偏好」各三分之一，
 * 操作栏通栏。这样五张卡能一屏排下，不必纵向滚动。
 */
export function DataSettings() {
  return (
    <div className="settings-section data-section">
      <SettingsHeader title="数据管理" description="配置的导出 / 导入与本地数据的清除" />

      <div className="data-grid">
        <ConfigTransferSettings />
        <DataCleanupSettings />
      </div>
    </div>
  );
}
