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

/** 全局错误边界：渲染崩溃时展示可恢复界面，而非白屏 */
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="app-crash">
          <h1>界面出错了</h1>
          <p className="app-crash-msg">{String(this.state.error.message || this.state.error)}</p>
          <button className="btn-send" onClick={() => location.reload()}>
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// 兜底错误收集：未捕获异常/未处理 Promise 拒绝至少留痕，便于用户反馈排查
window.addEventListener('error', (e) => {
  console.error('[renderer:error]', e.message, e.error);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer:unhandledrejection]', e.reason);
});

// 先从主进程文件存储恢复全部配置（连接/SSH/API/设置等），再挂载应用——
// 双写保证 dev 端口切换 / 打包后 origin 变化不丢数据
void (async () => {
  await syncAllFromDisk();
  // API 敏感数据（请求/历史/环境变量）预解密入缓存，渲染前就绪
  await initSecureStore();
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <ThemeProvider>
          <SettingsProvider>
            <App />
          </SettingsProvider>
        </ThemeProvider>
      </ErrorBoundary>
    </React.StrictMode>
  );
})();
