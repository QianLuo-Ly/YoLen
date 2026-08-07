import { MODULES } from '@/features';
import type { ModuleKey } from '@shared/types';

interface Props {
  active: ModuleKey;
  onSelect: (key: ModuleKey) => void;
}

/** 顶部导航栏：品牌 + 模块导航（替代 VS Code 式 ActivityBar 与 StatusBar） */
export default function TopNav({ active, onSelect }: Props) {
  const mainModules = MODULES.filter((m) => m.key !== 'settings');
  const settingsModule = MODULES.find((m) => m.key === 'settings');

  return (
    <header className="topnav">
      <nav className="topnav-nav" aria-label="模块导航">
        {mainModules.map((m) => (
          <button
            key={m.key}
            className={`topnav-item${active === m.key ? ' active' : ''}`}
            onClick={() => onSelect(m.key)}
          >
            {m.icon}
            <span className="topnav-item-label">{m.label}</span>
          </button>
        ))}
      </nav>
      <div className="topnav-right">
        {settingsModule && (
          <button
            className={`topnav-item topnav-settings${active === 'settings' ? ' active' : ''}`}
            title="设置"
            onClick={() => onSelect('settings')}
          >
            {settingsModule.icon}
            <span className="topnav-item-label">设置</span>
          </button>
        )}
      </div>
    </header>
  );
}
