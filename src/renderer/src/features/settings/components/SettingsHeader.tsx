import appIcon from '@/assets/icon.png';

interface Props {
  title: string;
  description: string;
}

/** 设置面板统一头部：品牌 logo + 标题 + 描述 */
export function SettingsHeader({ title, description }: Props) {
  return (
    <header className="settings-header">
      <img className="settings-header-logo" src={appIcon} alt="YoLen" />
      <div className="settings-header-text">
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
    </header>
  );
}
