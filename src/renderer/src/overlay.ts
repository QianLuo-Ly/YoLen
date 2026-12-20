import './styles/variables.css';
import './overlay.css';
import appIcon from '@/assets/icon.png';

/**
 * 更新安装期覆盖窗口（overlay.html）的脚本。
 * 只做三件事：套用用户主题（浅/深 + 自定义强调色）、填入版本号、放应用图标。
 * 主题由主进程从 userData/store 读出后经 query 传入（新进程的 localStorage 未必已同步）。
 */
const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'light' ? 'light' : 'dark';
document.documentElement.dataset.theme = theme;

const accent = params.get('accent');
if (accent && /^#[0-9a-fA-F]{6}$/.test(accent)) {
  document.documentElement.style.setProperty('--accent-base', accent);
}

const logo = document.getElementById('uv-logo');
if (logo instanceof HTMLImageElement) logo.src = appIcon;

const version = (params.get('version') ?? '').trim().replace(/^v/i, '');
const title = document.getElementById('uv-title');
if (title && version) title.textContent = `正在安装 YoLen v${version}`;
