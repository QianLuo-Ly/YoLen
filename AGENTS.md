# AGENTS.md — YoLen 项目开发规范

> **最高优先级的编码约束**，会话启动自动加载，干活前必读。
> 覆盖：架构分层、文件放置、质量门禁、防返工守则。**不能只为实现功能牺牲代码质量，
> 也不能"写完再复盘返工"——按 §5 一次写对。**
> 结构：§1-§4 = 硬规则（必须遵守）；§5 = 规则背后的真实缺陷案例；§6-§7 = 查阅类。
> 若本文件内容被截断，请直接读取源文件补齐 §5 之后的部分。

## 1. 架构分层

```
src/
├── shared/          # 主/渲染进程共享（纯数据，禁止依赖 React / Electron）
│   ├── types/       #   ModuleKey / DbKind / MqKind / IpcChannels / ThemeMode
│   └── utils.ts     #   ENC_PREFIX / buildQueryString / messageOf / detectJsonFormat
├── main/            # Electron 主进程（Node 环境）
│   ├── index.ts     #   生命周期入口（尽量薄：启动编排 + 异常兜底）
│   ├── window.ts    #   窗口工厂
│   ├── proxy.ts     #   统一出网出口（proxyFetch，见 §3）
│   ├── net/         #   backoff（退避曲线单一来源）· reconnectScheduler（可注入定时器的重连）
│   ├── drivers/     #   registry（驱动→官方包映射）· install（按需直装）· loader
│   └── ipc/
│       ├── index.ts     # 注册中心（先装 security/trust 可信来源守卫）
│       ├── lifecycle.ts # 常驻连接回收钩子（见 §5.4）
│       ├── secret.ts    # 解密统一入口（勿在模块内另写）
│       ├── validateCommon.ts # 通用入参校验（checkId / checkPort / isPlainObject）
│       ├── security/    # trust（IPC 来源守卫）· tls / tlsOptions / tlsValidate · sshFingerprint
│       └── handlers/    # api/ · db/ · mq/ · ssh/ 为子目录，其余一模块一文件
│                        # db/sqlite/ = SQLite worker 线程（protocol / worker / host / classify），
│                        #   同步 WASM 必须跑在这里，见 §3「阻塞性执行」
├── preload/         # contextBridge：api.ts（受 shared 类型约束）+ index.ts
└── renderer/src/    # React 渲染进程
    ├── main.tsx · App.tsx（应用壳：布局 + 顶层状态）
    ├── app/         #   TopNav / Sidebar / ModuleContent
    ├── assets/      #   icon.png + brand/{db,mq}/（运行必备品牌图标，候选图标见 §1 末）
    ├── components/  #   icons/（SVG 图标库）· ui/（含 ui/driver、ui/brand）
    ├── providers/ hooks/ utils/   # ThemeProvider · 通用 hooks · toast/format/persist/connectionStore
    ├── features/    #   业务模块，一模块一目录（注册见 features/index.ts 的 MODULES）
    │   ├── terminal/    #   SSH 终端 + SFTP + 端口转发 + parseLog 日志联动
    │   ├── database/    #   15 类型 + SQL 控制台 + 表数据/Redis/Mongo/ES/时序测量 视图
    │   ├── api-client/  #   HTTP/WS/SSE/Socket.IO/GraphQL + 压测 + 代码生成
    │   ├── mq/          #   RabbitMQ / Kafka / ActiveMQ / RocketMQ（Pulsar 占位未实现）
    │   ├── settings/    #   外观 / 代理 / 字体 / 关于 / 更新日志
    │   └── types.ts     #   ModuleMeta
    └── styles/global.css  # 18 个分片 @import 汇总，勿调 import 顺序
```

### 文件放置决策表

| 内容 | 放哪里 |
|---|---|
| 主/渲染进程共用的类型 | `src/shared/types/` |
| 跨模块复用的 UI | `src/renderer/src/components/ui/` |
| 图标 | `src/renderer/src/components/icons/` |
| 全局状态（主题等） | `src/renderer/src/providers/` |
| 某模块专属组件/hooks/页面 | `src/renderer/src/features/<module>/` |
| 主进程窗口/服务逻辑 | `src/main/`（按职责拆文件，勿堆进 index.ts） |
| IPC 安全原语（来源守卫 / TLS / 指纹） | `src/main/ipc/security/` |
| 在用品牌图标 | `src/renderer/src/assets/brand/{db,mq}/`，接入新类型时移入并补 `ui/brand/*BrandIcon` 的映射表 |
| 未接入的候选品牌图标 | 项目根 `assets/brand-candidates/`（源码外，不进构建） |

> **`src/renderer/src/assets/` 只放正在被 import 的资源**。零引用图标一律归档到
> `assets/brand-candidates/`——留着不会进产物（Vite 只打包被 import 的文件），
> 但会让目录检索变成考古现场。

## 2. 新增模块 / 功能的标准流程

1. **建目录**：`features/<module>/`，导出 `ModuleMeta`
2. **登记**：`features/index.ts` 的 `MODULES`
3. **主进程能力**：`main/ipc/handlers/<module>/` 注册 handler（单文件模块可直接平铺，成组能力建子目录，
   参照 `api/` `db/` `mq/` `ssh/`；通道名进 `shared/types` 的
   `IpcChannels`）→ 在 `shared/types/preload.ts` 的 `YolenApi` 上声明方法 →
   `preload/api.ts` 用 `invoke()` 实现（`satisfies YolenApi` 双向校验）
4. **驱动**：模块依赖 npm 驱动包时（DB/MQ），在 `main/drivers/registry.ts` 登记
   「驱动→官方包+版本范围」，运行时 `ensureDriver()` 直装到 `userData/drivers/`，
   **禁止打进安装包**（electron-builder.yml 已 `!drivers/**`）
5. **门禁**（全绿才算完成；包管理器固定 pnpm，依赖构建脚本白名单在 `pnpm-workspace.yaml` 的 `allowBuilds` 维护）：
   ```
   pnpm typecheck   # 零错误
   pnpm lint        # 无 error（warnings 尽力清零）
   pnpm test        # Vitest 全绿
   pnpm build       # 构建通过
   pnpm css:audit   # 动了 styles/ 之后必跑
   ```
6. **交付前自审**：对照 §5.8 清单逐条过——这是把「写完再返工」变成「一次写对」的关键一步

## 3. 编码守则

- **复用优先**：先查 `components/ui` → `components/icons` → `providers` → `hooks/` → `utils/` →
  `shared/`（含 `shared/utils`）→ 各 feature 已有实现。通用组件必须下沉共享层。
- **共享类型单一来源**：跨进程类型定义在 `shared/types`，禁止两端各写一份。
- **不重复造轮子**：能用成熟库（xterm.js / ssh2 / 官方驱动包 / electron 内置）就用。
- **依赖归类（直接决定安装包体积）**：electron-builder 会把 `dependencies` +
  `optionalDependencies` 整个复制进 asar（`files` 白名单管不到 node_modules）。
  - **直接依赖必须显式声明**：pnpm 不做扁平提升，源码/测试里 import 的第三方包必须写在
    `package.json`（漏写会在 typecheck/单测直接找不到，如 @codemirror/* 系列）。
  - **仅渲染层用、已被 Vite 打进 `out/renderer` 的库一律放 devDependencies**
    （react / @xterm/* / @codemirror/* / @uiw/* / socket.io-client 等）——放 dependencies
    等于在 asar 里再存一份同样代码（实测白占 ~13MB）
  - **`dependencies` 只留主进程运行时 require 的包**：ssh2 / tar / semver / undici
    （经 `lazyRequire` 动态 require，rollup 无法静态打包）
  - **驱动一律不放 dependencies / optionalDependencies**（含 mssql）：全走运行时直装
- **驱动运行时直装**：`main/drivers/install.ts`（含 sha512 校验），版本用 `registry.ts`
  的 semver 范围锁定。细则：**单一事实源**（范围与 `package.json` devDeps 同步维护，
  避免"本地类型 A 版本、运行时装 B 版本"错位）、**只升不降**、**只用官方包**（禁止锁精确版本、
  禁止 fork）。
- **出网统一走 `main/proxy.ts` 的 `proxyFetch()`**：❌ 不要直接 `fetch` / `net.fetch`
  （后者走 Chromium 网络栈会绕开用户配置的代理）。类型上取 `RequestInit['dispatcher']`，
  ❌ 不要 `import type { Dispatcher } from 'undici'`（两套 undici-types 交叉类型不可满足）。
- **连接生命周期**：主进程常驻连接（SSH / WS / SSE / DB / MQ）在 `main/ipc/lifecycle.ts`
  注册回收回调（`onRendererContextLost` 覆盖关窗/刷新/崩溃；`registerQuitCleanup` 退出时等待
  关闭）。新增常驻连接必须接这两个钩子，❌ 不要自己挂 `webContents.on('destroyed')`。
- **阻塞性执行不得留在主进程**：同步原生扩展、同步 WASM（sql.js）、CPU 密集超 50ms 的计算
  一律进 `worker_threads`，否则一条病态查询就能让整个应用失去响应（连取消按钮的 IPC 都收不到）。
  落地范式见 `main/ipc/handlers/db/sqlite/`（protocol / worker / host / classify 四件套：
  主线程只管队列与超时，worker 只管执行，纯判定抽 classify 供两端共用）。
  - worker 脚本要在 `electron.vite.config.mts` 的 main 里加**第二个 rollup 入口**，
    并在 `electron-builder.yml` 的 `asarUnpack` 里解包（Node 的 Worker **不走** Electron 的
    asar 补丁，asar 内的脚本读不到）；运行时用 `existsSync` 判断解包版是否存在再决定路径，
    ❌ 不要为此 `import electron` 判断 `isPackaged`（会让该模块无法单测）。
  - worker 里 ❌ 不能 `require('electron')`（拿到的是可执行文件路径字符串，`app.getPath()` 直接抛错），
    路径类参数由主线程算好经 `workerData` 传进去。
  - 同步执行无法被打断 → 超时/取消只能 `terminate()`。因此**超时必须让连接整体失效**并
    从 `connections` 摘除 + 广播（否则状态点假活）；已提交数据靠「写后即时落盘」保证不丢。
  - worker 侧必须串行处理消息：一旦 `await`（如落盘）就有下一条消息插队的窗口。
- **凭据**：解密统一走 `main/ipc/secret.ts`；渲染层只传 `enc:` 密文。
- **错误渠道**：IPC 调用统一经 `preload/api.ts` 的 `invoke()`（内部剥离 Electron 管道前缀），
  新增 preload 方法用 `invoke` 而非裸 `ipcRenderer.invoke`。
- **退避曲线只有一份**：`main/net/backoff.ts` 的 `BackoffPolicy` / `backoffDelay` /
  `shouldRetry`（默认 2s→4s→8s 封顶 30s、5 次停）。新增第三条重连链路必须复用。
- **并发时序必须可注入定时器**：`main/net/reconnectScheduler.ts` 的 `createReconnector`
  把「等待中取消 / 握手期取消 / 握手期间用户已手动重连 / 迟到连接丢弃」做成可测纯逻辑。
  **内联在 IPC handler 里的竞态守卫等于不可测**，一律按此模式外提。
- **`connections` map 不变量：「在里面 = 真连着」**。因此等待自动重连的连接不在其中，
  也不受既有清理钩子覆盖——新增此类「过渡态」注册表必须同时提供 `xxxTargets` 旁侧映射，
  并在两个清理钩子里用**快照副本**遍历（`[...map]`，取消会在迭代中删键）。
- **`node:vm` 沙箱：`codeGeneration` 只管沙箱域，管不住宿主域对象**。凡把宿主对象注入 `vm`
  上下文都等于开后门（`x.constructor.constructor('return process')()`）。做法：沙箱域内自建
  global（`main/ipc/handlers/api/apiScript.ts` 的 `SANDBOX_BOOTSTRAP`），跨域只传**原型为 null 的
  bridge**（函数亦 `setPrototypeOf(fn, null)`），数据传 **JSON 文本**，并加
  `microtaskMode:'afterEvaluate'`（否则 `Promise.then` 里的死循环会逃出 `timeout`）。
  **安全断言必须自己实测复现，不能读注释或依赖「测试全绿」**。
- **类型安全**：strict 已开启，禁止 `any` 绕过；IPC 通道要有类型定义。
- **格式统一**：提交前 `pnpm format`。
- **更新日志**：发版前按 `docs/RELEASE.md` 附录 A 更新根目录 `CHANGELOG.md`。
  优化与修复**合并为一节 `### 🛠 优化&修复`，固定放在该版本最后**，正文只有一句
  「修复了一些问题和优化使用体验」，❌ 不逐条描述缺陷与改动（细节留在提交说明/代码注释里）。
- **安全底线**：`contextIsolation: true` + `sandbox: true` + CSP（生产禁 unsafe-inline），
  不因实现便利降低安全。

### 产品底线（直接约束编码决策）

开发前参考 `docs/PRODUCT.md`。以下四条优先于「实现方便」：

- **联动护城河**：跨模块工作流打通是核心卖点。新功能优先考虑与现有模块联动
  （shared 类型 + 事件），而不是孤立堆功能。
- **轻量 + 秒开**：控制依赖体积（大依赖 `React.lazy`、驱动运行时直装）；
  查询/渲染设上限防冻结（SQL 1000 行、表格 500 行、BLOB 64KB）。
  **安装包紧贴 Gitee 100MB 附件上限，新增依赖前先量体积。** 当前 97.3MB（余量 ~2.7MB），
  已通过 `scripts/afterPack.cjs` 剔除 WebGPU/Vulkan 二进制（-7MB）与依赖包文档；
  再要腾空间只剩「降 Electron 版本」或「换分发渠道」两条，压缩参数（7z `-mx=9` + NSIS 原样存储）
  没有余量。**发版前必须 `ls -l dist/*.exe` 复量。**
- **统一配置**：连接/凭据/环境变量集中存储、统一加密（safeStorage），一套配置处处可用。
- **每模块交付前自问**：「它比 VS Code + 对应插件强在哪？」强在联动/轻量/统一，不深不做。

## 4. 禁止事项

- ❌ 把业务逻辑堆进 `main/index.ts` 或 `App.tsx`
- ❌ 在 `shared/` 引入 React / Electron（破坏共享层纯净性）
- ❌ 内联 SVG 图标（用 `components/icons/`）
- ❌ 复制粘贴造成重复实现（必须抽取复用）
- ❌ 未通过 typecheck / lint / test / build 就交付
- ❌ 凭据明文持久化、静默明文回退（见 5.3）
- ❌ 逐 chunk `toString('utf8')` 解码流式数据、先全量缓冲再截断响应体（见 5.1）
- ❌ 无限 append 的列表、逐键全量持久化、每块一条 IPC（见 5.5）

## 5. 防返工编码守则

> 来源：2026-08 全模块审查（修复 63 项 + 安全根因治理）、2026-10 全量审查。
> 每条附「案例」= 真实缺陷，写代码时对照，一次到位。

### 5.1 数据流与解码

- **流式解码**：按块到达的文本流（SSH 输出、SSE、WS 帧、文件流）必须用 `StringDecoder`
  或 `TextDecoder` 流式模式跨块解码。❌ 禁止 `chunk.toString('utf8')` 逐块独立解码。
  案例：ssh 逐 chunk 解码致中文分块边界乱码（P1）。
  ```ts
  import { StringDecoder } from 'node:string_decoder';
  const decoder = new StringDecoder('utf8');
  stream.on('data', (d: Buffer) => emit(target, id, 'data', decoder.write(d)));
  stream.on('end', () => emit(target, id, 'end', decoder.end()));
  ```
- **进度/推送事件节流**：按块触发的事件必须节流（≤10 次/秒），**结束事件必须保证送达**。
  案例：SFTP 每 ~64KB 一条 IPC，1GB ≈1.6 万条 IPC + 1.6 万次 setState（P2）。
- **响应体流式读取 + 上限**：用 `body.getReader()` 流式读，累计超限即 abort；
  ❌ 禁止 `await response.arrayBuffer()` 全量缓冲后截断（案例：大响应 OOM，P1）。

**大小上限速查**：HTTP 响应体 10MB（截断标记）｜SSE 单连接输出 1MB｜管理 API 响应 1MB｜
命令字符串 4KB｜普通字符串 1MB｜凭据密文 1.4MB｜SQL 5MB｜SFTP 写文本 2MB｜单元格/BLOB 64KB。

### 5.2 IPC 通道（每个 handler 必过 5 项）

> 可信来源守卫（`security/trust.ts`）只解决"谁在调"，不解决"传了什么"。每个 handler 必须自校验参数。

| # | 校验项 | 规则 |
|---|---|---|
| 1 | 类型 | typeof / `Number.isFinite`，非预期类型直接拒绝 |
| 2 | 长度上限 | 按上表速查（命令 4KB、普通 1MB、凭据密文 1.4MB、SQL 5MB…） |
| 3 | 数值范围 | port 1-65535；行/列/计数 clamp；先 `Number.isFinite` 再 `Math.round` |
| 4 | 白名单 | 枚举参数（kind/op/type/authType）白名单 Set 校验 |
| 5 | 结构 | 对象参数校验关键字段形状（非空 + 必要字段存在） |

```ts
ipcMain.handle(IpcChannels.XXX_YYY, async (event, name: string, port: number, kind: Kind) => {
  if (!isTrustedSender(event)) throw new Error('IPC 调用来源不可信');
  if (typeof name !== 'string' || !name.trim() || name.length > 253) throw new Error('名称不合法');
  if (!Number.isFinite(port) || port < 1 || port > 65535) throw new Error('端口不合法');
  if (!KIND_SET.has(kind)) throw new Error(`不支持的类型：${kind}`);
  // ...业务
});
```

### 5.3 凭据与安全

- **加密落盘**：密码/token/私钥一律 `window.yolen.encryptSecret`（safeStorage，`enc:` 前缀）；
  ❌ 禁止明文持久化（localStorage / userData / 导出文件 / 日志）。
- **加密可用性告警**：保存凭据前查 `window.yolen.isEncryptionAvailable()`，不可用时展示
  `components/ui/EncryptionWarning`，❌ 禁止静默明文回退（案例：Linux 无 keyring 静默明文，P2）。
- **解密只在主进程 + key 白名单**：渲染层不接触已存密文的明文；解密 handler 按用途白名单
  （`DECRYPT_ALLOWED_KEYS`）。新增读回密文场景先评估能否主进程内解析。
- **错误脱敏**：连接类错误统一 `friendlyDbError(error, kind)`（`//user:pass@` → `//***@`），
  ❌ 禁止裸 `messageOf` 透传驱动错误；fetch 失败解包 `error.cause`。
- **渲染安全**：❌ `dangerouslySetInnerHTML` / `eval` / `new Function`；
  远端数据（API 响应、SSH 输出、MQ 消息体）一律文本渲染；远端文本进提示条/标题前剥转义序列
  （CSI `\x1b\[[0-9;?]*[ -/]*[@-~]`、OSC `\x1b\][\s\S]*?(\x07|\x1b\\)`）；
  用户可控正则执行前做长度（≤200）+ 危险模式校验（防 ReDoS）；
  生产 CSP 禁 `script-src 'unsafe-inline'`。
- **TLS 默认严格校验**：自签名须导入 CA 或显式选「放宽校验」，❌ 不要为了连通性把
  `rejectUnauthorized` 硬编码为 false（案例：1.8.3 前的默认值等于给中间人开门）。
- **凭据有三种形态，导出/迁移时区别对待**（契约见 `shared/types/config-transfer.ts`）：
  字段级 `enc:` 密文（代价只是重填）/ 整块密文（`api.*` 经 `secureStore.ts`，
  **跨机器静默不可读**，须排除或明文导出并告警）/ 明文（settings 代理密码）。
  `containsSecrets` 随文件走，导入方也要告警。

### 5.4 异步与生命周期

- **代际守卫**：可能乱序返回的异步（查询/加载/重连/轮询）必须有 `requestSeq`/generation，
  只接受最新代际，❌ 禁止旧响应覆盖新状态（案例：useRedisKey 加载竞态，P2；正例 useQueryView）。
- **代际表不随连接销毁清除**：代际号判定的是「本次握手是否已被更新请求取代」，与连接存亡无关。
  案例：`destroyConnection` 顺手删表 → 已有连接时重连，握手成功反被判「已被取代」而丢弃。
- **同 id 覆盖前先回收旧连接**：否则并发同 id 时旧 client 变成「表里查不到、keepalive 常开、
  无入口可关」的常驻连接（其 close 回调会被「条目已被替换」判定拦掉）。
- **断开/销毁补发状态事件**：主动断开必须补发（如 `exit`）让 UI 同步，且先摘监听再销毁
  （案例：SSH_DISCONNECT 不推 exit 致会话视图卡"已连接"，P2）。
- **重连退避**：指数退避 + 连续失败 N 次停止 + 重连成功瞬间检查
  `if (userClosed || dead) { void next.close(); return; }`。
- **全局清理**：长连接接 `lifecycle.ts` 两个钩子；preload 的 `onXxxEvent` 返回的取消订阅
  **必须调用**。

### 5.5 防写放大与性能

- **编辑持久化防抖**：编辑类操作触发持久化必须防抖（≥300ms，用 `useDebouncedPersist`），
  ❌ 禁止逐键全量序列化+加密+双写+广播（案例：SSE/GraphQL 表格逐键全量加密写盘，P2）。
- **`setState` 基于前值更新必须用 updater**（`setX(prev => ...)`），**不可在 updater 里读闭包
  同名 state**：同批次连续触发会被 React 合并渲染，闭包值全程陈旧，症状是「只生效一次」。
  下标运算抽到纯函数（如 `renderer/utils/listNav.ts` 的 `clampIndex` / `stepIndex`）并单测。
- **列表设上限**：实时消息/日志必须裁剪（默认 1000 条，`prev.slice(-MAX)`）。
- **IPC 聚合**：高频小事件（终端逐键、逐 chunk 输出）先聚合（rAF / 合并小 chunk）再发。
- **大数据不过 IPC 整块传**：大文件/大单元格主进程流式处理；BLOB 过 IPC 前截断为
  `[BLOB 已截断: N bytes]`；SQL 结果分页拉取。
- **先截断再序列化**：大结果集先截到上限再转换（案例：先为几十万行做 BigInt 转换与 BLOB hex
  编码再丢弃，白烧 CPU）。

### 5.6 复用与单一事实源

- **先查后写**：`components/ui` → `components/icons` → `hooks/` → `utils/` → `shared/` →
  各 feature 已有实现（KeyValueTable / ensureConnected / useApiSend 等）。
- **跨模块能力走共享通道**：通用能力（加密 `security:*`、存储 `store:*`）走共享通道；
  ❌ 禁止业务模块借用他模块命名的 IPC 通道（案例：SSH/MQ 曾借用 `db:encrypt-secret`，P3）。
- **类型单一来源**：跨进程类型在 `shared/types`；**新增 preload 方法必须在
  `shared/types/preload.ts` 的 `YolenApi` 上声明**——`env.d.ts` 只引用 `YolenApi`，
  `preload/api.ts` 以 `satisfies YolenApi` 双向校验（缺方法/多方法/签名不符均编译报错）。
  常量同理（IpcChannels / STORE_ALLOWED_KEYS / ENC_PREFIX）。
- **持久化**：渲染层 `utils/persist.ts` 的 `persistLocal` 双写 localStorage + 主进程文件；
  主进程 `handlers/store.ts` 是**一键一文件**（`userData/store/<key>.json`，原子写 + 损坏备份）。
- **配置迁移主进程只做文件层**（校验 / 选文件 / 原子写 / 导入前 `stat` 限 1MB），
  **不持有任何模块知识**——配置的真实归属与「当前生效值」在渲染层各 store 里。

### 5.7 错误处理与 UX

- 所有异步路径 catch 且返回结构化 `{ ok: false, error }`，❌ 禁止吞错
  （emit 前确认目标存在——案例：SSE 校验失败时 emit 被静默丢弃致面板卡"连接中"，P2）。
- **IPC 错误码契约**（@shared/ipcError）：预期业务失败走 `{ ok:false, error }`；
  需要渲染层**程序化区分失败类型**时主进程 `throw new IpcError(code, message)`
  （code 枚举见 ipcError.ts），`security/trust.ts` 全局包装自动编码、preload 自动解码为 `e.code`，
  渲染层用 `getIpcErrorCode(e)` 消费。**只给真正需要分型的错误打码**——未打码错误
  原样透传文案（code 为 undefined），不为"以后可能有用"贴标签。
- 错误文案给可操作提示（"驱动未安装，请先下载" 优于原始堆栈）；服务端堆栈
  （Jolokia/Java 异常）清洗首行 + 截断（≤120 字符）。
- 危险操作（删除/清空/覆盖/写操作）必须有确认弹窗或明确提示。
  影响行数超过预期（如 UPDATE > 1 行）应报错中止，❌ 不要静默落库。
- **样式没有单测兜底**：改 CSS 只读 diff 不可靠，用 headless 浏览器读计算样式验算，
  或跑 `pnpm css:audit`。

### 5.8 交付自审清单

- [ ] typecheck / lint / test / build 全绿
- [ ] IPC 5 项校验已过（5.2）
- [ ] 凭据加密链路完整、错误脱敏、日志无密钥（5.3）
- [ ] 流式解码 / 节流 / 响应体上限（5.1）
- [ ] 异步代际守卫、连接无泄漏、断开有事件、重连有退避（5.4）
- [ ] 无逐键持久化、无无限列表、IPC 有聚合（5.5）
- [ ] 复用检查通过、无重复实现、新增 preload 方法已在 `YolenApi` 声明（5.6）
- [ ] 纯函数已补 vitest 单测（与源码同目录 `*.test.ts`）
- [ ] 危险操作有确认、错误提示可操作（5.7）
- [ ] 注释符合 §5.9 格式（无 §编号交叉引用、无历史叙事、导出函数有 @param/@returns）
- [ ] 已按 `docs/RELEASE.md` 附录 A 更新 `CHANGELOG.md`

### 5.9 注释规范

> 目标：**注释只写代码无法自证的信息**——约束、取舍、陷阱。判断标准一句话：
> 删掉这条注释，后来者会不会改错代码？不会就删。

**三种注释，各自固定格式：**

```ts
/**
 * 职责：一句话说清这个文件干什么（≤1 行）
 * 约束：改之前必须知道的前提（可选，≤3 条，每条 1 行）
 * 限制：已知不支持 / 会出错的情况（可选，≤3 条）
 */

/**
 * 一句话说明这个导出符号的契约或非显然约束（单行，不复述名字）
 * @param 名 含义（约束：取值范围 / 单位 / 是否可为空）
 * @returns 返回什么（空值 / 错误 / 副作用）
 */
export function doSomething(a: string, b?: number): Foo

// 行内：只解释「为什么这么写」，不解释「这行在做什么」
```

**文件头块注释 ≤12 行**（含 `/**` 与 `*/`）；含多类型差异矩阵等硬信息时允许到 14 行，
再长说明该移到 `docs/` 或拆文件。纯工具/纯类型文件可完全省略。

**`@param` / `@returns` 的边界（不搞形式主义）：**

| 情形 | 要求 |
|---|---|
| 导出函数，参数 ≥2 个，或含布尔/数字/回调/可选参数 | 必须逐个 `@param` + `@returns` |
| 导出函数，返回非 void | 必须有 `@returns`（写明空值/错误返回） |
| 导出函数，单参数且含义自证（`formatBytes(bytes)`） | 可只写一行说明 |
| React 组件 | **不写** `@param`（props 类型已自证） |
| 内部私有函数 | 仅在有非显然约束/陷阱时写 |

`@param` 只写**含义与约束**，❌ 不写类型（TS 已表达）。

**禁止（清理存量时按此四类删）：**

- ❌ **交叉引用项目文档编号**：`AGENTS.md §5.3`、`§5.2 #1`、`AGENTS §5.6`。
  文档改版后这些引用会静默腐烂，且读者还得跳一次。约束本身就地写一句话，或干脆不写。
  （外部标准引用**保留**：`RFC 6265 §5.1.4`、`NJS-005` 这类指向外部规范的必须留。）
- ❌ **历史叙事**：「本项目历史行为是……」「此前……」「早就允许……但没有任何一处读取它」。
  演变过程属于 `CHANGELOG.md` 和 commit message，代码注释只描述**当前状态**。
- ❌ **复述代码**：`/** 存储文件 */ const STORE_FILE = 'x.json'`、`// 遍历数组`。
- ❌ **语气化表达**：感叹、吐槽、自嘲（「界面配了个寂寞」）。

**保留（这些看着长但有价值，别当冗余删）：**

- 设计取舍论证（为什么选 A 不选 B，如 `main/proxy.ts` 为何用 undici dispatcher）
- 已知限制与踩坑（精度丢失、服务端不认 emoji、驱动契约 NJS-005）
- 上限数值的**来源**（为什么是 1MB / 253 / 64KB）

## 6. 模块内部分层速查

> 只列「改代码前必须知道的分层」。**db 模块是模板，新模块对齐这个模式。**

### db/（15 类型）

| 层 | 文件 | 职责 |
|---|---|---|
| 注册中心 | `index.ts` | 驱动管理 / 连接生命周期 / 凭据加解密安全通道（跨模块共用） |
| 分发 | `meta.ts` / `ops.ts` | 元数据 / 执行 / 写操作的 IPC 薄分发（无业务逻辑，先过 validate） |
| 连接 | `conn.ts` + `conn<Kind>.ts` × 11 | kind → 实现的分发（协议兼容走 `isMysqlFamily`）；每类一个建连/query 文件 |
| 生命周期 | `util.ts` · `tunnel.ts` · `queryRegistry.ts` | 连接池 / SSH 隧道 / 取消查询（依赖 electron） |
| 纯函数 | `errors` / `serialize` / `sqlClassify` / `validate` / `import*` | **无 electron 依赖，全部可单测** |
| 适配器 | `adapters/` | `base.ts`（接口+兜底，独立存放避免循环依赖）· `index.ts`（`Record` 编译期穷尽）· 每协议族一个 · `dialect.ts` |

**链路**：`loadTablesOf` → `window.yolen.listDbTables` → `DB_LIST_TABLES` → `meta.ts`
（validate → 取连接）→ `adapterFor(kind).listTables` → `conn.query` → 驱动。

**新增类型动 5 处**（协议兼容可跳过 ③④）：① `shared/types/db.ts` 的 `DB_KINDS` +
`DB_KIND_CAPABILITIES` → ② `drivers/registry.ts` 的 `DB_DRIVERS` → ③ `connXxx.ts` + `conn.ts`
分发（兼容则进 `MYSQL_FAMILY_KINDS`）→ ④ `adapters/xxx.ts` + `adapters/index.ts` 登记 →
⑤ 渲染层一般免改，确认 `DbBrandIcon` / `connectionString` 有覆盖。
> 达梦（dm）是个反例提醒：**协议不同但占位符同为 `?`**，别顺手塞进 `isMysqlFamily`——
> 它的事务、`SET SCHEMA`、日期取数都与 mysql 链路不同，独立 `connDm.ts` + `dm.ts` 适配器反而更省事。
**新 family（非 SQL 方言）额外动**：`DbFamily` 联动 `CANCELABLE_DB_KINDS` /
`DB_KIND_CAPABILITIES.canSqlConsole` 门控（见 db.test.ts 的族一致性断言）+ `ModuleContent.tsx`
视图分发 + 专属视图组件（参照 InfluxDB 的 `MeasurementView`：Flux 结果转表后复用 `ResultTable`）。

**测试**：同目录 `*.test.ts`；纯函数直接测、适配器用假连接测、SQLite 走真实引擎（sql.js）；
**服务器型库可用「真模块 + 本地 mock 服务器」做集成回归**（参照 connInflux.smoke.test.ts：
vi.mock('electron') 只桩 app.getPath/safeStorage，把官方驱动包复制进临时 drivers 目录，
即可在 vitest 内加载真实 connXxx.ts 打本地 HTTP mock——优于 ck-smoke.mjs 的手工契约复刻）。

### ssh/（原 1298 行按职责拆 5 个）

`runtime.ts`（连接表/事件/超时/节流，**勿导出裸 map**，否则子模块 ↔ index 循环导入）·
`connection.ts`（拨号/TOFU 指纹/跳板机/并发代际）· `lifecycle.ts`（登记/重连/回收）·
`sftp.ts`（惰性建通道+复用/传输/同名覆盖确认）· `index.ts`（仅 24 条通道的校验与注册）。

**改这些文件的核对手法**：`git show HEAD:<file>` 取旧版 → sed 归一化旧访问器名 → diff →
`nl` 逐条比对通道名与顺序。纯搬运重构靠这个，不靠「看起来对」。

## 7. 文档地图

只留 5 份：`README.md`（对外门面）· **本文件**（编码规范，自动加载）· `docs/PRODUCT.md`
（蓝图与路线图，定方向前读）· `docs/RELEASE.md`（发版 SOP + 日志规范，发版时读）·
`CHANGELOG.md`（版本历史，append-only）。

> **新增文档前先问：能不能并进现有的一份？** 流程/历史类内容不进本文件——它们持续增长，
> 塞进自动加载文件只会让本文件膨胀，本文件只保留**可执行规则**。
