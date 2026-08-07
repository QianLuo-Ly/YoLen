import { useEffect, useState } from 'react';
import type { ModuleMeta } from '@/features';
import {
  getCurrentConnectionId,
  loadConnection,
  subscribeDbState
} from '@/features/database/store';

interface Props {
  module: ModuleMeta;
}

/** 底部状态栏：当前模块 + 数据库连接状态 + 运行时信息，类似 VS Code Status Bar */
export default function StatusBar({ module }: Props) {
  const v = window.yolen;
  const [connName, setConnName] = useState<string | null>(() => {
    const id = getCurrentConnectionId();
    return id ? loadConnection(id)?.name ?? null : null;
  });

  // 订阅数据库连接状态变化（连接/断开时更新显示）
  useEffect(
    () =>
      subscribeDbState(() => {
        const id = getCurrentConnectionId();
        setConnName(id ? loadConnection(id)?.name ?? null : null);
      }),
    []
  );

  return (
    <footer className="status-bar">
      <span className="status-left">
        {module.label}
        {connName && <span className="status-conn">已连接：{connName}</span>}
      </span>
      <span className="status-right">
        {v && (
          <>
            <span>Electron {v.versions.electron}</span>
            <span>Chromium {v.versions.chrome}</span>
            <span>Node {v.versions.node}</span>
            <span>
              {v.platform === 'darwin' ? 'macOS' : v.platform === 'win32' ? 'Windows' : v.platform}
            </span>
          </>
        )}
        {!v && <span>运行于浏览器预览模式</span>}
      </span>
    </footer>
  );
}
