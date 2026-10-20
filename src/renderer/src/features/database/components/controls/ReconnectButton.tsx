import { useState } from 'react';
import type { DbConnectionConfig } from '@shared/types';
import { RefreshIcon } from '@/components/icons/index';
import { showToast } from '@/utils/toast';
import { SIDEBAR_RELOAD_EVENT } from '../../../types';
import { markConnected, markDisconnected } from '../../store';
import { messageOf } from '@shared/utils';

/** 侧栏头部「重新连接」按钮：连接期间显示旋转动画并禁用，完成后自动恢复 */
export function ReconnectButton({ conn }: { conn: DbConnectionConfig }) {
  const [connecting, setConnecting] = useState(false);
  return (
    <button
      className={`sidebar-new${connecting ? ' sidebar-new-busy' : ''}`}
      title={connecting ? `正在连接 ${conn.name}…` : `重新连接 ${conn.name}`}
      disabled={connecting}
      onClick={() => {
        setConnecting(true);
        void (async () => {
          try {
            await window.yolen.disconnectDb(conn.id);
            markDisconnected(conn.id);
            const res = await window.yolen.connectDb(conn);
            if (res.ok) {
              markConnected(conn.id);
              showToast(`已连接 ${conn.name}`);
              window.dispatchEvent(new CustomEvent(SIDEBAR_RELOAD_EVENT, { detail: conn.id }));
            } else {
              showToast(`连接失败：${res.error ?? conn.name}`, 'error');
            }
          } catch (e) {
            // 捕获 IPC 层异常，避免 unhandled rejection
            showToast(`连接失败：${messageOf(e)}`, 'error');
          } finally {
            setConnecting(false);
          }
        })();
      }}
    >
      <RefreshIcon size={14} />
    </button>
  );
}
