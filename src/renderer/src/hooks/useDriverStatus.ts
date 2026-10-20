import { useCallback, useEffect, useState } from 'react';
import { messageOf } from '@shared/utils';

/**
 * 驱动安装状态管理（database / mq 连接表单共用）：
 * 挂载时查询已安装驱动 → 展示就绪/未下载 → 点击下载（官方 registry 直装）。
 * 各模块只提供 list 与 ensure 两个 IPC 调用。
 */
export function useDriverStatus<K extends string>(deps: {
  listDrivers: () => Promise<Array<{ kind: K; installed: boolean }>>;
  ensureDriver: (kind: K) => Promise<{ ok: boolean; error?: string }>;
  onInstalled?: (kind: K) => void;
}) {
  const { listDrivers, ensureDriver, onInstalled } = deps;
  const [installed, setInstalled] = useState<K[]>([]);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // 挂载时读取已安装驱动
  useEffect(() => {
    let cancelled = false;
    listDrivers()
      .then((list) => {
        if (!cancelled) setInstalled(list.filter((d) => d.installed).map((d) => d.kind));
      })
      .catch(() => {
        if (!cancelled) setInstalled([]);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载时执行一次
  }, []);

  const isReady = useCallback((kind: K) => installed.includes(kind), [installed]);

  const handleDownload = useCallback(
    async (kind: K) => {
      setDownloading(true);
      setDownloadError(null);
      try {
        const res = await ensureDriver(kind);
        if (res.ok) {
          setInstalled((prev) => (prev.includes(kind) ? prev : [...prev, kind]));
          onInstalled?.(kind);
        } else {
          setDownloadError(res.error ?? '驱动下载失败');
        }
      } catch (e) {
        setDownloadError(messageOf(e));
      } finally {
        setDownloading(false);
      }
    },
    [ensureDriver, onInstalled]
  );

  /** 清除下载错误（切换类型时调用） */
  const clearError = useCallback(() => setDownloadError(null), []);

  return { isReady, downloading, downloadError, handleDownload, clearError };
}
