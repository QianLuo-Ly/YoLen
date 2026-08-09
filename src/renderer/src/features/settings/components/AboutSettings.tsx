import { useEffect, useState } from 'react';
import type { AppInfo } from '@shared/types';
import { Card } from '@/components/ui/Card';
import appIcon from '@/assets/icon.png';

const TECH_STACK = [
  { name: 'Electron', desc: '跨平台桌面框架' },
  { name: 'React 19', desc: 'UI 渲染' },
  { name: 'TypeScript', desc: '类型安全' },
  { name: 'electron-vite', desc: '开发与构建' },
  { name: 'electron-builder', desc: '打包分发' }
] as const;

/** 关于页：版本信息 / 技术栈 / 许可 */
export function AboutSettings() {
  const [info, setInfo] = useState<AppInfo | null>(null);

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
