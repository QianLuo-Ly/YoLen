import { useEffect, useState } from 'react';
import type { AppInfo, UpdateCheckResult, UpdateDownloadProgress } from '@shared/types';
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
/** 内置下载状态机：空闲 / 下载中 / 下载完成 / 下载失败 */
type DownloadState = 'idle' | 'downloading' | 'downloaded' | 'error';

/** 关于页：版本信息 / 更新检查（内置下载 + 自动重启）/ 技术栈 / 许可 */
export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>('idle');
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null);
  const [downloadState, setDownloadState] = useState<DownloadState>('idle');
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null);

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

  // 订阅安装包下载进度：主进程流式推送，实时更新进度条
  useEffect(() => {
    return window.yolen.onUpdateDownloadProgress((p) => {
      setProgress(p);
      if (p.status === 'done') setDownloadState('downloaded');
      else if (p.status === 'error') setDownloadState('error');
    });
  }, []);

  /** 手动检查更新（结果展示在当前卡片，失败显示错误与重试） */
  const handleCheckUpdate = async () => {
    setUpdateState('checking');
    const result = await window.yolen.checkUpdate();
    setUpdate(result);
    setUpdateState(result.ok ? (result.hasUpdate ? 'update' : 'latest') : 'error');
  };

  /** 内置下载新版本（增量包优先：增量/全量由主进程按 delta 可用性决定，进度事件实时更新） */
  const handleDownload = async () => {
    setDownloadState('downloading');
    setProgress({
      status: 'downloading',
      mode: isDeltaUpdate() ? 'delta' : 'full',
      received: 0,
      total: 0,
      percent: 0
    });
    const result = await window.yolen.downloadUpdate();
    // 主进程失败时会推送 error 事件，这里兜底（防止事件与 invoke 竞态遗漏）
    if (!result.ok) setDownloadState('error');
  };

  /** 安装更新：增量自更新（应用变更 + 自动重启）/ 完整安装包（运行安装器 + 重启） */
  const handleInstall = async () => {
    setDownloadState('downloading');
    setProgress({
      status: 'applying',
      mode: 'delta',
      received: 0,
      total: 0,
      percent: 0,
      stage: '正在准备更新…'
    });
    const result = await window.yolen.installUpdate();
    if (!result.ok) setDownloadState('error');
  };

  const statusText = (): string => {
    switch (updateState) {
      case 'checking':
        return '正在检查更新…';
      case 'latest':
        return `已是最新版本 v${update?.latestVersion ?? ''}`;
      case 'update': {
        const deltaUsable =
          update?.delta != null && update.delta.from === info?.version;
        return deltaUsable
          ? `发现新版本 v${update?.latestVersion ?? ''}（当前 v${info?.version ?? '—'}），本次为增量更新（约 ${formatMB(
              update.delta!.size
            )}），下载后自动重启生效`
          : `发现新版本 v${update?.latestVersion ?? ''}（当前 v${info?.version ?? '—'}），需要下载完整安装包（约 90 MB）`;
      }
      case 'error':
        return `检查失败：${update?.error ?? '网络异常'}`;
      default:
        return `当前版本 v${info?.version ?? '—'}，点击按钮检查 Gitee 上的新版本`;
    }
  };

  const formatMB = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

  /** 本次更新是否走内容级增量（delta.from === 当前安装版本） */
  const isDeltaUpdate = (): boolean =>
    update?.delta != null && update.delta.from === info?.version;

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

        {/* 下载进度 / 应用进度 / 完成 / 失败 */}
        {downloadState === 'downloading' && (
          <div className="update-progress">
            <div className="update-progress-bar">
              <div
                className="update-progress-fill"
                style={{ width: `${progress?.percent ?? 0}%` }}
              />
            </div>
            <span className="update-progress-text">
              {progress?.status === 'applying'
                ? `正在应用更新… ${progress?.stage ?? ''} ${progress?.percent ?? 0}%`
                : `正在${progress?.mode === 'delta' ? '增量下载' : '全量下载'} v${
                    update?.latestVersion
                  }… ${progress?.percent ?? 0}%`}
              {progress?.status !== 'applying' && progress?.total
                ? `（${formatMB(progress.received)} / ${formatMB(progress.total)}）`
                : ''}
            </span>
          </div>
        )}
        {downloadState === 'downloaded' && (
          <div className="update-actions">
            <button className="update-download-btn" onClick={handleInstall}>
              <DownloadIcon size={14} strokeWidth={2} />
              {isDeltaUpdate() ? `更新并重启（v${update?.latestVersion}）` : `安装并重启（v${update?.latestVersion}）`}
            </button>
            <span className="update-hint">
              {isDeltaUpdate()
                ? '应用更新后会自动重启 YoLen（无需安装向导）'
                : '下载完成，点击安装后将自动重启 YoLen'}
            </span>
          </div>
        )}
        {downloadState === 'error' && (
          <div className="update-actions">
            <span className="update-hint">下载失败:{progress?.error ?? '网络异常'}</span>
            <button className="update-check-btn" onClick={handleDownload}>
              重试下载
            </button>
          </div>
        )}

        {/* 发现新版本：内置下载（增量/全量，替代跳转浏览器） */}
        {updateState === 'update' && downloadState === 'idle' && (
          <div className="update-actions">
            <button className="update-download-btn" onClick={handleDownload}>
              <DownloadIcon size={14} strokeWidth={2} />
              {isDeltaUpdate() ? `增量下载更新 v${update?.latestVersion}` : `下载更新 v${update?.latestVersion}`}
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
