import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ThemeProvider } from './providers/ThemeProvider';
import { SettingsProvider } from './providers/SettingsProvider';
import { applyInitialTheme } from './providers/theme';
import { applyInitialFonts } from './providers/font';
import { syncCriticalFromDisk, syncRestFromDisk, STORE_SYNCED_EVENT } from './utils/persist';
import { initSecureStore } from './utils/secureStore';
import './styles/global.css';

// 启动性能诊断（仅 URL 带 ?perf=1 时输出，由主进程 YOLEN_PERF=1 注入；正常启动零开销）
const PERF = new URLSearchParams(location.search).has('perf');
const perfT0 = performance.now();
function perfLog(tag: string): void {
  if (PERF) console.log(`[perf:renderer] ${tag}: ${Math.round(performance.now() - perfT0)}ms`);
}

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

// 首帧前仅同步「防闪烁」关键键（主题/设置/侧栏宽度），其余数据（连接/历史/敏感数据）
// 首帧后后台恢复——数据量再大也不阻塞首帧展示
void (async () => {
  await syncCriticalFromDisk();
  // 主题与字体必须在**同步之后、首次 render 之前**应用：两者都读 localStorage 的
  // `yolen.settings` / `yolen.theme`，而这两个键恰是本段刚同步的关键键——dev 端口切换 /
  // 打包后 origin 变化时 localStorage 是空的，先应用只会拿到默认值。主题有 ThemeProvider
  // 兜底重放，字体没有：表现为字号 / 等宽字体设置一直不生效，要等用户去设置页动一下才恢复。
  // 放在这里仍是首次 render 之前，防闪烁效果不变。
  applyInitialTheme();
  applyInitialFonts();
  perfLog('critical-sync-done');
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
  perfLog('render-called');
  // 首帧近似标记：render 提交后的下一次 rAF（浏览器即将绘制）；随后再启动后台数据恢复
  requestAnimationFrame(() => {
    perfLog('first-frame');
    // 首帧后后台恢复其余持久化数据 + 预解密 API 敏感数据；完成后广播 STORE_SYNCED_EVENT，
    // 各 store 失效内存缓存并刷新侧栏（主题等关键键已在首帧前同步，不涉及首帧路径）。
    // 顺序不可颠倒：先由 syncRestFromDisk 把磁盘密文恢复到 localStorage，initSecureStore
    // 才能解密入缓存 / 迁移旧明文；敏感键的磁盘写入由 secureStore 独占（见 persist.applySync）。
    setTimeout(() => {
      void (async () => {
        await syncRestFromDisk();
        await initSecureStore();
        window.dispatchEvent(new Event(STORE_SYNCED_EVENT));
        perfLog('background-sync-done');
      })();
    }, 0);
  });
})();
