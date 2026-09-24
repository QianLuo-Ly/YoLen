import { useEffect, useState } from 'react';
import { Modal } from '../Modal';
import { DRIVER_DOWNLOAD_DONE_EVENT, DRIVER_DOWNLOADING_EVENT } from './driverDownloadEvents';

/** 驱动下载中提示框（全局挂载一次）：订阅事件显示/隐藏，避免下载无感知 */
export function DriverDownloadModal() {
  const [driverName, setDriverName] = useState<string | null>(null);

  useEffect(() => {
    const onStart = (e: Event) => {
      const name = (e as CustomEvent<string>).detail;
      if (name) setDriverName(name);
    };
    const onDone = () => setDriverName(null);
    window.addEventListener(DRIVER_DOWNLOADING_EVENT, onStart);
    window.addEventListener(DRIVER_DOWNLOAD_DONE_EVENT, onDone);
    return () => {
      window.removeEventListener(DRIVER_DOWNLOADING_EVENT, onStart);
      window.removeEventListener(DRIVER_DOWNLOAD_DONE_EVENT, onDone);
    };
  }, []);

  return (
    <Modal open={driverName !== null} title="下载驱动" width={380} onClose={() => undefined}>
      <div className="driver-downloading">
        <span className="driver-spinner" aria-hidden="true" />
        <p>正在从官方 npm 源下载 {driverName} 驱动，请稍候…</p>
      </div>
    </Modal>
  );
}
