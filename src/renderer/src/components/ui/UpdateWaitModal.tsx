import appIcon from '@/assets/icon.png';
import { useUpdateWait } from '@/hooks/useUpdateWait';
import { isUpdateWaitVisible, type UpdateWaitState } from '@/utils/updateWaitStore';

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function textsOf(state: UpdateWaitState): { title: string; desc: string; note?: string } {
  const versionLabel = state.version ? ` v${state.version}` : '';
  switch (state.phase) {
    case 'preparing':
      return { title: '正在准备更新', desc: '正在获取新版本信息…', note: '请稍候 · 无需任何操作' };
    case 'downloading':
      return {
        title: `正在下载新版本${versionLabel}`,
        desc: '下载完成后会自动校验、安装并重启 YoLen',
        note: '期间无需任何操作'
      };
    case 'verifying':
      return {
        title: '正在校验安装包',
        desc: '下载已完成，正在校验安装包完整性与数字签名…',
        note: '请稍候 · 无需任何操作'
      };
    case 'installing':
      return {
        title: '正在安装更新',
        desc: 'YoLen 即将关闭并完成安装，完成后会自动重新打开',
        note: '期间无需任何操作'
      };
    case 'elevating':
      return {
        title: '需要管理员权限',
        desc: '请在系统弹出的 UAC 窗口中点击「是」，安装才能继续',
        note: '若没看到弹窗，请检查任务栏是否有闪烁的盾牌图标'
      };
    default:
      return { title: '', desc: '' };
  }
}

/**
 * 应用更新安装遮罩（全局挂载一次，位于 App 根部最上层）。
 *
 * 只在进入安装（覆盖更新）阶段时显示（installing / elevating，见 isUpdateWaitVisible）；
 * 下载与校验全程后台静默，不打断用户当前操作。
 *
 * 不可关闭：没有 × / 点击遮罩 / Esc 关闭入口——安装已进入主进程执行，
 * 半途收起只会让用户以为更新被取消而重复操作。失败时由主进程 error 事件
 * 把状态复位为 idle（遮罩消失 + toast 报错，可在「设置 → 关于」重试）。
 * 浅/深主题与强调色直接吃全局 CSS 变量，跟随用户在「设置 → 外观」的选择。
 * 应用退出后的安装期由独立覆盖窗口（src/renderer/overlay.html）接替展示同一套视觉。
 */
export function UpdateWaitModal() {
  const state = useUpdateWait();
  if (!isUpdateWaitVisible(state.phase)) return null;
  const { title, desc, note } = textsOf(state);
  const downloading = state.phase === 'downloading';

  return (
    <div
      className="update-wait-overlay"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="update-wait-title"
      aria-describedby="update-wait-desc"
    >
      <div className="update-wait-card">
        <div className="update-wait-badge" aria-hidden="true">
          <img className="update-wait-logo" src={appIcon} alt="" />
        </div>
        <h2 id="update-wait-title">{title}</h2>
        <p id="update-wait-desc" className="update-wait-desc">
          {desc}
        </p>
        <div className="update-wait-progress" aria-hidden={!downloading}>
          <div className="update-wait-bar">
            {downloading ? (
              <div className="update-wait-fill" style={{ width: `${state.percent}%` }} />
            ) : (
              <div className="update-wait-fill is-indeterminate" />
            )}
          </div>
          {downloading && (
            <span className="update-wait-meta">
              {state.percent}%
              {state.total > 0
                ? `（${formatMB(state.received)} / ${formatMB(state.total)}）`
                : `（已下载 ${formatMB(state.received)}）`}
            </span>
          )}
        </div>
        {note && <p className="update-wait-note">{note}</p>}
      </div>
    </div>
  );
}
