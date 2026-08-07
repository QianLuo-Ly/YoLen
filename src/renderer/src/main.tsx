import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ThemeProvider } from './providers/ThemeProvider';
import { SettingsProvider } from './providers/SettingsProvider';
import { applyInitialTheme } from './providers/theme';
import { applyInitialFonts } from './providers/font';
import { syncAllFromDisk } from './utils/persist';
import { initSecureStore } from './utils/secureStore';
import './styles/global.css';

// React 渲染前应用持久化的主题与字体，避免首帧闪烁
applyInitialTheme();
applyInitialFonts();

// 先从主进程文件存储恢复全部配置（连接/SSH/API/设置等），再挂载应用——
// 双写保证 dev 端口切换 / 打包后 origin 变化不丢数据
void (async () => {
  await syncAllFromDisk();
  // API 敏感数据（请求/历史/环境变量）预解密入缓存，渲染前就绪
  await initSecureStore();
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ThemeProvider>
        <SettingsProvider>
          <App />
        </SettingsProvider>
      </ThemeProvider>
    </React.StrictMode>
  );
})();
