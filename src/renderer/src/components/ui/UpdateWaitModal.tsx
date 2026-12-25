import appIcon from '@/assets/icon.png';
import { useUpdateWait } from '@/hooks/useUpdateWait';
import { UPDATE_PHASE_TEXTS, isUpdateWaitVisible } from '@/utils/updateWaitStore';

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
  // 可见阶段只有 installing / elevating：进度条恒为不定态，文案取自 store 的单一事实源
  const { title, desc, note } = UPDATE_PHASE_TEXTS[state.phase];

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
        <div className="update-wait-progress" aria-hidden="true">
          <div className="update-wait-bar">
            <div className="update-wait-fill is-indeterminate" />
          </div>
        </div>
        {note && <p className="update-wait-note">{note}</p>}
      </div>
    </div>
  );
}
