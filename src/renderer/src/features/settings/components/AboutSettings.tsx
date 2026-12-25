import { useEffect, useRef, useState } from 'react';
import type { AppInfo, UpdateCheckResult, UpdateDownloadProgress } from '@shared/types';
import { messageOf } from '@shared/utils';
import { Card } from '@/components/ui/Card';
import { DownloadIcon } from '@/components/icons';
import { formatSize } from '@/utils/format';
import { beginUpdateWait, cancelUpdateWait } from '@/utils/updateWaitStore';
import { SettingsHeader } from './SettingsHeader';

/** Node 平台标识符 → 可读系统名（win32 指 Windows API 家族，与 32 位无关） */
const PLATFORM_LABELS: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux'
};
/** Node 架构标识符 → 可读 CPU 架构 */
const ARCH_LABELS: Record<string, string> = {
  x64: 'x64',
  arm64: 'ARM64',
  ia32: 'x86'
};

/** 组装展示用平台文案，如「Windows · x64」；未知标识符原样保留 */
function formatPlatform(platform?: string, arch?: string): string {
  if (!platform) return '—';
  const os = PLATFORM_LABELS[platform] ?? platform;
  const cpu = arch ? (ARCH_LABELS[arch] ?? arch) : '';
  return cpu ? `${os} · ${cpu}` : os;
}

const TECH_STACK = [
  { name: 'Electron', desc: '跨平台桌面框架' },
  { name: 'React 19', desc: 'UI 渲染' },
  { name: 'TypeScript', desc: '类型安全' },
  { name: 'electron-vite', desc: '开发与构建' },
  { name: 'electron-builder', desc: '打包分发' }
] as const;

/** 检查更新状态机：空闲 / 检查中 / 已是最新 / 有新版 / 失败 */
type UpdateState = 'idle' | 'checking' | 'latest' | 'update' | 'error';
/** 更新状态机：空闲 / 下载中 / 自动安装中 / 失败（下载完成后由主进程自动安装，无需手动点击） */
type DownloadState = 'idle' | 'downloading' | 'installing' | 'error';

/** 关于页：版本信息 / 更新检查（自动下载 + 静默安装重启 + 失败重试）/ 技术栈 / 许可 */
export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>('idle');
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null);
  const [downloadState, setDownloadState] = useState<DownloadState>('idle');
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null);
  /** 下载/安装失败原因（invoke 返回值优先，进度事件兜底） */
  const [errorText, setErrorText] = useState('');
  // 检查/下载都是异步：IPC 返回（含 reject）时本页可能已切走，setState 必须带卸载守卫
  const mountedRef = useRef(true);
  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  // 订阅更新进度：主进程流式推送下载进度，下载完成后自动进入静默安装并重启
  useEffect(() => {
    return window.yolen.onUpdateDownloadProgress((p) => {
      setProgress(p);
      // done 到 installing 之间主进程要做签名校验（最多 15s），提前切到「安装中」
      // 避免进度条停在 100% 却仍显示「正在下载」。
      if (p.status === 'done' || p.status === 'installing' || p.status === 'elevating') {
        setDownloadState('installing');
      } else if (p.status === 'error' || p.status === 'install-error') {
        setErrorText(p.error ?? '');
        setDownloadState('error');
      }
    });
  }, []);

  /** 手动检查更新（结果展示在当前卡片，失败显示错误与重试） */
  const handleCheckUpdate = async () => {
    setUpdateState('checking');
    try {
      const result = await window.yolen.checkUpdate();
      if (!mountedRef.current) return;
      setUpdate(result);
      setUpdateState(result.ok ? (result.hasUpdate ? 'update' : 'latest') : 'error');
    } catch (e) {
      if (!mountedRef.current) return;
      setUpdate({
        ok: false,
        hasUpdate: false,
        currentVersion: info?.version ?? '',
        latestVersion: '',
        error: `${messageOf(e)}（请检查网络或代理设置后重试）`
      });
      setUpdateState('error');
    }
  };

  /** 手动触发一次自动更新（下载完成后主进程自动静默安装并重启） */
  const handleDownload = async () => {
    setDownloadState('downloading');
    setErrorText('');
    setProgress({ status: 'downloading', received: 0, total: 0, percent: 0 });
    // 与启动自动更新共用同一份带守卫的状态：仅无进行中会话时领起新会话并取得代际号，
    // 返回 null 表示已有会话在跑（进度由事件继续驱动），本入口无权复位它
    const session = beginUpdateWait(update?.latestVersion ?? null);
    try {
      const result = await window.yolen.downloadUpdate();
      // 主进程失败时会推送 error 事件，这里兜底（防止事件与 invoke 竞态遗漏）
      if (!result.ok && session !== null) {
        cancelUpdateWait(session);
        if (mountedRef.current) {
          setErrorText(result.error ?? '');
          setDownloadState('error');
        }
      }
      // session === null 时 ok:false 只表示主进程「已有下载任务进行中」早退，
      // 进度事件仍在推，本页进度条照常走，不误报失败
    } catch (e) {
      // IPC reject 时主进程不推事件，必须由本次下载的持有者复位遮罩并给可操作错误
      cancelUpdateWait(session);
      if (mountedRef.current) {
        setErrorText(`${messageOf(e)}（可点击「重试下载」）`);
        setDownloadState('error');
      }
    }
  };

  /**
   * 失败重试：一律重新下载。
   * 安装包不在磁盘上留（成功与否都清理），所以没有「只重试安装」这条捷径 ——
   * 安装阶段的失败（如 UAC 被拒）同样要靠重新下载取得安装包。
   */
  const handleRetry = async () => {
    await handleDownload();
  };

  const statusText = (): string => {
    switch (updateState) {
      case 'checking':
        return '正在检查更新…';
      case 'latest':
        return `已是最新版本 v${update?.latestVersion ?? ''}`;
      case 'update':
        return `发现新版本 v${update?.latestVersion ?? ''}（当前 v${info?.version ?? '—'}），将自动下载、安装并重启（约 90 MB）`;
      case 'error':
        return `检查失败：${update?.error ?? '网络异常'}`;
      default:
        return `当前版本 v${info?.version ?? '—'}，点击按钮检查 GitHub 上的新版本`;
    }
  };

  return (
    <div className="settings-section">
      <SettingsHeader title="关于 YoLen" description="一站式开发者工具箱" />

      <Card title="版本信息">
        <div className="about-grid">
          <div className="about-item">
            <span className="about-label">应用版本</span>
            <span className="about-value">{info?.version ?? '—'}</span>
          </div>
          <div className="about-item">
            <span className="about-label">平台</span>
            <span className="about-value">{formatPlatform(info?.platform, info?.arch)}</span>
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

        {/* 下载进度 / 完成 / 失败 */}
        {downloadState === 'downloading' && (
          <div className="update-progress">
            <div className="update-progress-bar">
              <div
                className="update-progress-fill"
                style={{ width: `${progress?.percent ?? 0}%` }}
              />
            </div>
            <span className="update-progress-text">
              {`正在下载 v${update?.latestVersion ?? ''}… ${progress?.percent ?? 0}%`}
              {progress?.total
                ? `（${formatSize(progress.received)} / ${formatSize(progress.total)}）`
                : ''}
            </span>
          </div>
        )}
        {downloadState === 'installing' && (
          <div className="update-actions">
            <span className="update-hint">
              {progress?.status === 'elevating'
                ? '已在系统弹窗中请求管理员权限（UAC）：请点击「是」完成安装，安装完成后 YoLen 会自动重启'
                : '下载完成，正在自动安装并重启 YoLen（安装目录保持不变，无需任何操作）'}
            </span>
          </div>
        )}
        {downloadState === 'error' && (
          <div className="update-actions">
            <span className="update-hint">
              更新失败：{errorText || progress?.error || '网络异常'}
            </span>
            <button className="update-check-btn" onClick={handleRetry}>
              重试下载
            </button>
          </div>
        )}

        {/* 发现新版本：手动触发一次自动更新（正常由启动检查自动完成，无需点击） */}
        {updateState === 'update' && downloadState === 'idle' && (
          <div className="update-actions">
            <button className="update-download-btn" onClick={handleDownload}>
              <DownloadIcon size={14} strokeWidth={2} />
              {`立即更新 v${update?.latestVersion}`}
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

      <p className="settings-hint">
        产品定位与设计原则见项目文档 docs/PRODUCT.md；版本记录见「更新日志」。
      </p>
    </div>
  );
}
