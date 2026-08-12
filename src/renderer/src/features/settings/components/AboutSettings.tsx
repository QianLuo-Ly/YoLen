import { useEffect, useState } from 'react';
import type { AppInfo, UpdateCheckResult } from '@shared/types';
import { Card } from '@/components/ui/Card';
import { DownloadIcon } from '@/components/icons';
import appIcon from '@/assets/icon.png';

const TECH_STACK = [
  { name: 'Electron', desc: '跨平台桌面框架' },
  { name: 'React 19', desc: 'UI 渲染' },
  { name: 'TypeScript', desc: '类型安全' },
  { name: 'electron-vite', desc: '开发与构建' },
  { name: 'electron-builder', desc: '打包分发' }
] as const;

/** 检查更新状态机：空闲 / 检查中 / 已是最新 / 有新版 / 失败 */
type UpdateState = 'idle' | 'checking' | 'latest' | 'update' | 'error';

/** 关于页：版本信息 / 更新检查 / 技术栈 / 许可 */
export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>('idle');
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.yolen
      .getAppInfo()
      .then((v) => {
        if (!cancelled) setInfo(v);
      })
      .catch(() => {
        if (!cancelled) setInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 手动检查更新（结果展示在当前卡片，失败显示错误与重试） */
  const handleCheckUpdate = async () => {
    setUpdateState('checking');
    const result = await window.yolen.checkUpdate();
    setUpdate(result);
    setUpdateState(result.ok ? (result.hasUpdate ? 'update' : 'latest') : 'error');
  };

  /** 打开下载页（version.json 的 url 或 Gitee releases 页兜底） */
  const handleDownload = () => {
    if (update?.url) void window.yolen.openUpdatePage(update.url);
  };

  const statusText = (): string => {
    switch (updateState) {
      case 'checking':
        return '正在检查更新…';
      case 'latest':
        return `已是最新版本 v${update?.latestVersion ?? ''}`;
      case 'update':
        return `发现新版本 v${update?.latestVersion ?? ''}（当前 v${info?.version ?? '—'}）`;
      case 'error':
        return `检查失败：${update?.error ?? '网络异常'}`;
      default:
        return `当前版本 v${info?.version ?? '—'}，点击按钮检查 Gitee 上的新版本`;
    }
  };

  return (
    <div className="settings-section">
      <header className="settings-header about-header">
        <img src={appIcon} alt="YoLen 图标" className="about-logo" />
        <div>
          <h1>关于 YoLen</h1>
          <p>一站式开发者工具箱</p>
        </div>
      </header>

      <Card title="版本信息">
        <div className="about-grid">
          <div className="about-item">
            <span className="about-label">应用版本</span>
            <span className="about-value">{info?.version ?? '—'}</span>
          </div>
          <div className="about-item">
            <span className="about-label">平台</span>
            <span className="about-value">{info?.platform ?? '—'}</span>
          </div>
          <div className="about-item">
            <span className="about-label">Electron</span>
            <span className="about-value">{info?.versions.electron ?? '—'}</span>
          </div>
          <div className="about-item">
            <span className="about-label">Chromium</span>
            <span className="about-value">{info?.versions.chrome ?? '—'}</span>
          </div>
          <div className="about-item">
            <span className="about-label">Node.js</span>
            <span className="about-value">{info?.versions.node ?? '—'}</span>
          </div>
        </div>
      </Card>

      <Card title="检查更新">
        <div className="setting-row">
          <div className="setting-row-text">
            <span className="setting-row-title">YoLen 更新</span>
            <span className="setting-row-desc">{statusText()}</span>
          </div>
          <button
            className="update-check-btn"
            onClick={handleCheckUpdate}
            disabled={updateState === 'checking'}
          >
            {updateState === 'checking' ? '检查中…' : '检查更新'}
          </button>
        </div>
        {updateState === 'update' && update?.notes && (
          <p className="update-notes">{update.notes}</p>
        )}
        {updateState === 'update' && (
          <div className="update-actions">
            <button className="update-download-btn" onClick={handleDownload}>
              <DownloadIcon size={14} strokeWidth={2} />
              去下载 v{update?.latestVersion}
            </button>
          </div>
        )}
        {updateState === 'error' && (
          <div className="update-actions">
            <button className="update-check-btn" onClick={handleCheckUpdate}>
              重试
            </button>
          </div>
        )}
      </Card>

      <Card title="技术栈">
        <ul className="about-stack">
          {TECH_STACK.map((t) => (
            <li key={t.name}>
              <span className="about-stack-name">{t.name}</span>
              <span className="about-stack-desc">{t.desc}</span>
            </li>
          ))}
        </ul>
      </Card>

      <Card title="许可">
        <p className="module-desc">
          YoLen 基于 MIT 许可证开源。界面为原创设计，图标为自绘 SVG。
          依赖的第三方开源组件遵循其各自许可证。
        </p>
      </Card>

      <p className="settings-hint">产品定位与设计原则见项目文档 docs/PRODUCT.md。</p>
    </div>
  );
}
