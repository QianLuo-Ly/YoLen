import { useUpdateWait } from '@/hooks/useUpdateWait';
import { OPEN_SETTINGS_ITEM_EVENT } from '@/app/events';
import { formatUpdateStatus, isUpdateStatusVisible } from '@/utils/updateWaitStore';

/**
 * 侧栏底部后台更新状态栏（VS Code 风格）：下载 / 校验阶段显示旋转图标与进度，
 * 点击跳到「设置 → 关于」查看完整进度；安装阶段由全屏遮罩接管，自动收起。
 */
export function UpdateStatusBar() {
  const state = useUpdateWait();
  if (!isUpdateStatusVisible(state.phase)) return null;
  const { label, progress, percent } = formatUpdateStatus(state);

  return (
    <button
      type="button"
      className="update-statusbar"
      title="查看更新详情"
      onClick={() =>
        window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_ITEM_EVENT, { detail: 's-about' }))
      }
    >
      <span className="update-statusbar-spinner" aria-hidden="true" />
      <span className="update-statusbar-label">{label}</span>
      {progress && <span className="update-statusbar-progress">{progress}</span>}
      {percent !== undefined && (
        <span className="update-statusbar-track" aria-hidden="true">
          <span className="update-statusbar-fill" style={{ width: `${percent}%` }} />
        </span>
      )}
    </button>
  );
}
