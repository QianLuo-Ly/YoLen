import { useEffect, useState } from 'react';

/**
 * 系统安全存储（safeStorage）不可用提示：
 * Linux 无 keyring / 部分打包环境加密不可用时，凭据将以明文落盘。
 * 各连接表单与密码输入处复用本组件，避免四处重复探测逻辑。
 */
export function EncryptionWarning() {
  const [available, setAvailable] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void window.yolen
      .isEncryptionAvailable()
      .then((ok) => {
        if (!cancelled) setAvailable(ok);
      })
      .catch(() => {
        // 探测失败按可用处理（不打扰）；写入路径仍有 secureStore 的一次性告警兜底
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (available) return null;
  return (
    <p className="security-warn">
      当前系统安全存储不可用，密码将以明文保存在本地，请谨慎使用
    </p>
  );
}
