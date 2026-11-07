import { SettingsHeader } from './SettingsHeader';
import { ConfigTransferSettings } from './ConfigTransferSettings';
import { DataCleanupSettings } from './DataCleanupSettings';

/**
 * 数据管理页（原「配置迁移」+「数据清理」合并）：
 * 导出 / 导入配置在前，清除本地数据在后，共用一个双栏瀑布流容器。
 * 子组件渲染纯卡片片段（无 section 壳），分栏由外层 .settings-section 统一控制。
 */
export function DataSettings() {
  return (
    <div className="settings-section">
      <SettingsHeader
        title="数据管理"
        description="配置的导出 / 导入与本地数据的清除"
      />

      <ConfigTransferSettings />
      <DataCleanupSettings />
    </div>
  );
}
