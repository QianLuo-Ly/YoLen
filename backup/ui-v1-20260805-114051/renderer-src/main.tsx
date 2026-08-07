import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ThemeProvider } from './providers/ThemeProvider';
import { SettingsProvider } from './providers/SettingsProvider';
import { applyInitialTheme } from './providers/theme';
import { applyInitialFonts } from './providers/font';
import './styles/global.css';

// React 渲染前应用持久化的主题与字体，避免首帧闪烁
applyInitialTheme();
applyInitialFonts();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <SettingsProvider>
        <App />
      </SettingsProvider>
    </ThemeProvider>
  </React.StrictMode>
);
