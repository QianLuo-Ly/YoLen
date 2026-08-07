import { MODULES, type ModuleMeta } from '@/features';
import type { ModuleKey } from '@shared/types';
import appIcon from '@/assets/icon.png';

interface Props {
  active: ModuleKey;
  onSelect: (key: ModuleKey) => void;
}

function ActivityItem({
  m,
  active,
  onSelect
}: {
  m: ModuleMeta;
  active: ModuleKey;
  onSelect: (key: ModuleKey) => void;
}) {
  return (
    <button
      title={m.label}
      className={`activity-item${active === m.key ? ' active' : ''}`}
      onClick={() => onSelect(m.key)}
    >
      {m.icon}
      <span className="activity-label">{m.label}</span>
    </button>
  );
}

/** 最左侧的活动栏：主模块竖排在上，设置固定沉底，类似 VS Code Activity Bar */
export default function ActivityBar({ active, onSelect }: Props) {
  const mainModules = MODULES.filter((m) => m.key !== 'settings');
  const footerModules = MODULES.filter((m) => m.key === 'settings');

  return (
    <nav className="activity-bar" aria-label="模块导航">
      <div className="activity-logo" title="YoLen">
        <img src={appIcon} alt="YoLen" />
      </div>
      {mainModules.map((m) => (
        <ActivityItem key={m.key} m={m} active={active} onSelect={onSelect} />
      ))}
      <div className="activity-spacer" />
      {footerModules.map((m) => (
        <ActivityItem key={m.key} m={m} active={active} onSelect={onSelect} />
      ))}
    </nav>
  );
}
