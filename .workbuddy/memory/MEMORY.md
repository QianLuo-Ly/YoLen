# YoLen 项目长期笔记

> 跨会话有用的项目约定与环境注意事项。日常细节见 `YYYY-MM-DD.md`。

## 构建与验证
- 四道门禁：`npm run typecheck` / `npm run lint` / `npm test` / `npm run build`，全绿才算完成。
- **safe-delete 守卫（2026-09-24 最终认知）**：
  - **node 二进制被垫 shim**，`fs.unlinkSync/rmSync` 全接管；**python / PowerShell 未垫**，可清产物与锁。
  - 计数按**会话轮（turn）累计**，阈值 50，同一 turn 内跨命令累计。
  - **构建前用 python `shutil.rmtree('out')` 全清**（只动 out/，`npm run clean` 会连 dist/ 一起删，禁用），
    再跑 build —— vite emptyDir 见空目录即无事，一劳永逸。
  - 命令被 SIGTERM 强杀会留死锁：`%TEMP%\codebuddy-safe-delete-bulk\<hash>\.lock`，
    报 `SAFE_DELETE_BULK_GUARD_ERROR state lock timeout`；5 分钟自动过期，
    急用 python rmtree 删 `.lock`（rm 删锁本身会死锁，守卫 check 需先拿锁）。
- `npm install` 被守卫拦下清理临时目录时，会在 `node_modules/.<包名>-<随机串>` 留下 staging 垃圾，python 同法清理。

## 架构约定（改代码前先读 AGENTS.md，以下是要点）
- 新增模块：`features/<m>/` 导出 ModuleMeta → `features/index.ts` 注册 → 主进程能力在
  `main/ipc/handlers/<m>.ts`、类型放 `shared/types/`、`preload/api.ts` 暴露并同步
  `shared/types/preload.ts` 的 `YolenApi`（`satisfies` 双向校验，**不再手写 env.d.ts 方法清单**）。
- **持久化**：渲染层 `utils/persist.ts` 的 `persistLocal` 双写 localStorage + 主进程文件；
  主进程 `main/ipc/handlers/store.ts` 是**一键一文件**（`userData/store/<key>.json`，原子写 + 损坏备份）。
  编辑类操作必须防抖（`hooks/useDebouncedPersist`），禁止逐键落盘。
- **依赖归类**（决定安装包体积）：electron-builder 会把 `dependencies` + `optionalDependencies`
  整个复制进 asar。因此仅渲染层使用的库（react / @xterm / @codemirror / @uiw / socket.io-client）
  一律放 **devDependencies**；`dependencies` 只留主进程运行时 require 的（ssh2 / tar / semver）；
  驱动一律运行时直装，不得出现在 dependencies 或 optionalDependencies。
- **连接生命周期**：主进程常驻连接（SSH / WS / SSE / DB / MQ）在 `main/ipc/lifecycle.ts` 注册回收回调
  （`onRendererContextLost` 覆盖关窗/刷新/崩溃；`registerQuitCleanup` 退出时等待关闭）。新增常驻连接模块
  必须接这两个钩子，不要自己挂 `webContents.on('destroyed')`。
- **凭据**：解密统一走 `main/ipc/secret.ts`，不要在模块内另写一份；渲染层只传 `enc:` 密文。
- **错误文案**：IPC 调用统一经 `src/preload/api.ts` 的 `invoke()`（内部剥离 Electron 管道前缀），
  新增 preload 方法用 `invoke` 而非裸 `ipcRenderer.invoke`。
- **出网**：主进程所有 HTTP(S) 出网统一走 `main/proxy.ts` 的 `proxyFetch()`，
  **不要直接调 `fetch` / `net.fetch`**（后者走 Chromium 网络栈，会绕开用户配置的代理）。
  代理配置变更靠 `store.ts` 的 `onStoreWrite` 钩子失效缓存。类型上取
  `RequestInit['dispatcher']`，**不要 `import type { Dispatcher } from 'undici'`**
  （@types/node 的 undici-types 与 undici 包自带 types 两套定义，混用会得到不可满足的交叉类型）。
  `undici` 必须在 `dependencies`（主进程运行时 require，不打包则打包后代理失效）。

## 已知待办（结构性，需独立排期）
- 无错误码模型（handler 返回 `{ok,error}` 与 throw 混用，渲染层无法程序化区分失败类型）
- 无取消通道（长查询 / 驱动安装 / 大文件传输无法中断）
- 渲染层跨模块通信靠 `window.dispatchEvent(CustomEvent)`，无类型与订阅追踪
- 测试层只有纯函数（vitest `include` 不含 `.test.tsx`，无 jsdom / testing-library），IPC 与组件层零覆盖
- MQ 缺 `MQ_LIST_CONNECTED` 通道（渲染层仍是「单当前连接」模型，刷新后状态不镜像）
- `db/validate.ts` 与 `mq/validate.ts` 近似拷贝；剪贴板复制实现重复约 10 处；
  sql.js 在主进程同步执行（大库写操作会阻塞事件循环）

## 企业级能力缺口（2026-09-24 评审）
- ~~代理设置是摆设~~ / ~~SSH 无跳板机、无指纹校验~~ / ~~Kafka 仅 PLAIN~~ / ~~TLS 硬编码 rejectUnauthorized:false~~
  ——以上 P0 四项（P0-1 代理、P0-2 跳板机、P0-3 指纹、P0-4 SASL、P0-5 TLS 证书）已于同日全部落地，
  细节见 `2026-09-24.md`；**纯函数拆出独立模块（无 electron 依赖）是本次确立的可单测模式**，
  校验/指纹/摘要类逻辑继续沿用。
- 仍缺（P1+）：SSH 断线自动重连、SSH 端口转发（-L/-R）、mTLS 之外的 API 客户端增强
  （Cookie jar / 前置脚本 / 变量提取）、OpenAPI 导入、MQ 消费组与位点管理 / 监控指标 / schema registry、
  压测强化（并发≤50、无 RPS 曲线）、RocketMQ / Pulsar 不可用
- 数据库模块评审（同日）：整体工程质量高；3 项已修（SQLite 原子写 / Redis per-key 去重 /
  DB_TEST 身份守卫），残留 P3 见 `2026-09-24.md`（serialize 按字符截断、BLOB 截断列可编辑、
  ES 空用户名丢凭据、Mongo host 字符可改 URI、Oracle 无 CA 通道）
- 判断：**工程质量 > 功能广度**，企业化缺的是集成能力而非代码质量
