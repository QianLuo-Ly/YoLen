import { useEffect, useState } from 'react';
import { Modal } from '../Modal';
import { DRIVER_DOWNLOAD_DONE_EVENT, DRIVER_DOWNLOADING_EVENT } from './driverDownloadEvents';

/**
 * 驱动下载中提示框（全局挂载一次）：订阅事件显示/隐藏，避免下载无感知。
 *
 * 可关闭：下载在主进程进行，关掉这个提示框**不会**中断下载（进度仍会在侧栏驱动区推进）。
 * 此前 onClose 是空函数——× 按钮和 Esc 都没反应，慢网下载时用户会以为界面卡死。
 */
export function DriverDownloadModal() {
  const [driverName, setDriverName] = useState<string | null>(null);
  /** 用户已手动收起提示（下载继续，下次开始下载时重新弹出） */
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const onStart = (e: Event) => {
      const name = (e as CustomEvent<string>).detail;
      if (name) {
        setDriverName(name);
        setDismissed(false);
      }
    };
    const onDone = () => {
      setDriverName(null);
      setDismissed(false);
    };
    window.addEventListener(DRIVER_DOWNLOADING_EVENT, onStart);
    window.addEventListener(DRIVER_DOWNLOAD_DONE_EVENT, onDone);
    return () => {
      window.removeEventListener(DRIVER_DOWNLOADING_EVENT, onStart);
      window.removeEventListener(DRIVER_DOWNLOAD_DONE_EVENT, onDone);
    };
  }, []);

  return (
    <Modal
      open={driverName !== null && !dismissed}
      title="下载驱动"
      width={380}
      onClose={() => setDismissed(true)}
    >
      <div className="driver-downloading">
        <span className="driver-spinner" aria-hidden="true" />
        <p>正在从官方 npm 源下载 {driverName} 驱动，请稍候…</p>
      </div>
      <p className="settings-hint">可以关闭本提示，下载会在后台继续，进度见左侧驱动区。</p>
    </Modal>
  );
}
