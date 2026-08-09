/**
 * 驱动状态展示 + 下载按钮（database / mq 连接表单共用）：
 * 就绪 → 显示 ✓；未下载 → 下载按钮（下载中禁用）。
 */
interface Props {
  ready: boolean;
  downloading: boolean;
  onDownload: () => void;
}

export function DriverStatusRow({ ready, downloading, onDownload }: Props) {
  return (
    <span className={`driver-state${ready ? ' ready' : downloading ? ' downloading' : ''}`}>
      {ready ? '驱动已就绪' : downloading ? '下载中…' : '驱动未下载'}
      {ready ? (
        <span className="driver-ready">✓</span>
      ) : (
        <button className="btn-save driver-btn" disabled={downloading} onClick={onDownload}>
          {downloading ? '下载中…' : '下载驱动'}
        </button>
      )}
    </span>
  );
}
