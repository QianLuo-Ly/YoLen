import { app, webContents, type WebContents } from 'electron';

/**
 * 主进程常驻资源的归属与回收（连接生命周期底座）。
 *
 * 背景：SSH / WebSocket / SSE / DB / MQ 的连接都常驻主进程，不随 React 组件卸载释放，
 * 必须由主进程自己知道「什么时候该回收」。此前各模块各写一套清理钩子，而且只挂了
 * webContents 的 'destroyed' —— 而**整页刷新不会触发 'destroyed'**：
 * Ctrl+R / location.reload()（main.tsx 的 ErrorBoundary 兜底重载）/ HMR 全量刷新，
 * 都会销毁渲染层 JS 上下文但保留同一个 webContents。刷新后 React cleanup 不执行，
 * 且 WS/SSE 的 connectionId 是每次挂载新生成的 UUID，旧连接在主进程彻底不可寻址，
 * 只能等到窗口关闭才回收 —— 终端跑大输出 / WS 长连接面板开着时刷新一次就多留一套
 * socket / SSH client / keepalive 定时器，反复刷新线性累积。
 *
 * 本模块把「渲染上下文失效」与「应用退出」两类时机统一收口，业务模块只注册回调，
 * 不再各自挂钩子（避免同一个关注点出现多份实现与漂移的清理覆盖范围）。
 */

/** 渲染上下文失效清理：窗口销毁 / 整页刷新 / 渲染进程崩溃 */
type ContextCleanup = (contents: WebContents) => void;

const contextCleanups: ContextCleanup[] = [];
const hookedContents = new WeakSet<WebContents>();
let hookInstalled = false;

function runContextCleanups(contents: WebContents): void {
  for (const cleanup of contextCleanups) {
    try {
      cleanup(contents);
    } catch (error) {
      // 单个模块清理失败不影响其余模块（否则一个异常会让其它连接全部泄漏）
      console.error('[lifecycle] 渲染上下文清理失败:', error);
    }
  }
}

function hookContents(contents: WebContents): void {
  if (hookedContents.has(contents)) return;
  hookedContents.add(contents);
  contents.once('destroyed', () => runContextCleanups(contents));
  // 主框架导航（含刷新）：在新页面脚本执行**之前**触发。
  // 刻意不用 did-finish-load —— 那时渲染层已 mount 并拉过连接列表，
  // 清理会产生「界面显示已连接、主进程刚把它回收」的竞态。
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) runContextCleanups(contents);
  });
  // 渲染进程崩溃：JS 上下文已死，绑定其上的连接不会再被任何 UI 操作到
  contents.on('render-process-gone', () => runContextCleanups(contents));
}

/**
 * 注册「渲染上下文失效」清理回调（在 register*Handlers 内调用；可多次注册）。
 * 首次调用时安装全局钩子，覆盖已有与后续新建的所有 webContents。
 */
export function onRendererContextLost(cleanup: ContextCleanup): void {
  contextCleanups.push(cleanup);
  if (hookInstalled) return;
  hookInstalled = true;
  for (const wc of webContents.getAllWebContents()) hookContents(wc);
  app.on('web-contents-created', (_event, wc) => hookContents(wc));
}

/**
 * 向所有渲染上下文广播。
 * 替代 `BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]`：
 * 后者在 >1 窗口时只投递聚焦窗口，其它窗口的状态点会静默失效（单窗口假设渗透到了投递层）。
 */
export function broadcastToAll(channel: string, payload: unknown): void {
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) wc.send(channel, payload);
  }
}

/** 退出清理任务：可为同步（如 SSH 的 destroy）或异步（如 DB/MQ 的 close） */
type QuitCleanup = () => Promise<void> | void;

const quitCleanups: QuitCleanup[] = [];
let quitInstalled = false;
let quitting = false;

/** 退出清理最长等待：超时强制退出，避免半死连接把应用卡成「关不掉」 */
const QUIT_CLEANUP_TIMEOUT_MS = 3_000;

/** 注册应用退出清理（异步任务会被等待，最长 QUIT_CLEANUP_TIMEOUT_MS） */
export function registerQuitCleanup(cleanup: QuitCleanup): void {
  quitCleanups.push(cleanup);
}

/**
 * 安装退出拦截：before-quit 里等所有清理任务结算后再真正退出。
 *
 * 此前 db / mq 的写法是 `void Promise.allSettled(...)` 后立即返回 —— 进程不等 promise
 * 结算就退出了，Kafka offset 提交、MQ 未 ack 消息、DB 事务回滚、TCP FIN 都来不及完成
 * （SSH 因为是同步 destroy 才侥幸没这问题）。这里统一 preventDefault 后等待，并带超时兜底。
 */
export function installQuitCleanup(): void {
  if (quitInstalled) return;
  quitInstalled = true;
  app.on('before-quit', (event) => {
    // quitting 为 true 表示「清理已完成、主动二次 quit」，直接放行
    if (quitting || quitCleanups.length === 0) return;
    event.preventDefault();
    quitting = true;
    void (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(quitCleanups.map((cleanup) => Promise.resolve().then(cleanup))),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, QUIT_CLEANUP_TIMEOUT_MS);
          })
        ]);
      } finally {
        // 清理已结束：撤掉超时定时器，避免最后多等 3 秒
        if (timer) clearTimeout(timer);
      }
      app.quit();
    })();
  });
}
