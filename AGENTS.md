# AGENTS.md — YoLen 项目开发规范

> 本文件是**最高优先级的编码约束**，会话启动时自动加载，**干活前必读**。
> 所有功能开发必须遵守以下规范：架构分层、文件放置、代码质量门禁、防返工守则，缺一不可。
> **不能只为实现功能而牺牲代码质量，也不能"写完再复盘返工"——按 §5 一次写对。**

## 1. 架构分层（文件必须放在该在的位置）

```
src/
├── shared/          # 主/渲染进程共享（纯数据，禁止依赖 React / Electron）
│   └── types/       #   共享类型：ModuleKey / DbKind / MqKind / IpcChannels / ThemeMode 等
│   └── utils.ts     #   共享工具：ENC_PREFIX / buildQueryString / messageOf / detectJsonFormat
├── main/            # Electron 主进程（Node 环境）
│   ├── index.ts     #   生命周期入口（尽量薄，只做启动编排 + 异常兜底）
│   ├── window.ts    #   窗口工厂
│   ├── drivers/     #   运行时驱动管理（registry.ts 驱动→官方包映射 / install.ts 按需直装 / loader.ts 加载）
│   └── ipc/         #   IPC 注册中心
│       ├── index.ts #     注册中心（先装 trust.ts 可信来源守卫）
│       └── handlers/ #    业务 handler：db/ / mq/ / ssh/ 为子目录（按职责拆分），其余一模块一文件（api / sse / websocket / k8s / store / updater / bg）
├── preload/         # contextBridge 桥接
│   ├── api.ts       #   API 定义（受 shared 类型约束，window.yolen 分组）
│   └── index.ts     #   桥接入口
└── renderer/src/    # React 渲染进程（浏览器环境）
    ├── main.tsx     #   挂载入口
    ├── App.tsx      #   应用壳（布局 + 顶层状态）
    ├── app/         #   布局组件（TopNav / Sidebar / ModuleContent）
    ├── components/
    │   ├── icons/   #   SVG 图标库（全项目复用，禁止在业务代码里内联 svg）
    │   └── ui/      #   通用 UI（Card / EmptyState / Modal / Select / Switch / EncryptionWarning…）
    │                #   子目录：ui/driver/（驱动下载状态）· ui/brand/（Db/Mq 品牌图标与选择器）
    ├── providers/   #   全局上下文（ThemeProvider…）
    ├── hooks/       #   全局通用 hooks（useDriverStatus / useDebouncedPersist…）
    ├── utils/       #   通用工具（toast / format / persist / connectionStore / connectionString…）
    ├── features/    #   业务模块（feature-based，一模块一目录）
    │   ├── terminal/    #   终端：SSH 远程终端 + SFTP + 日志联动（parseLog.ts）
    │   ├── database/    #   数据库：9 类型 + SQL 控制台 + 表数据/Redis/Mongo/ES 视图
    │   │                #   components 按职责分：views/（主视图）· table/（结果表）· modals/（对话框）· controls/（选择器/按钮）· sql/（SQL 编辑器支撑）
    │   ├── api-client/  #   API 客户端：HTTP / WS / SSE / Socket.IO / GraphQL / 压测 / 代码生成
    │   │                #   components 按职责分：views/ · panels/（协议面板）· editor/（请求编辑）· modals/；根目录工具在 utils/
    │   ├── mq/          #   消息队列：RabbitMQ / Kafka / ActiveMQ
    │   ├── k8s/         #   Kubernetes：kubeconfig + Pod/Deployment/Service/日志
    │   ├── settings/    #   设置：外观 / 代理 / 字体 / 关于 / 更新日志
    │   ├── <module>/index.tsx   # 模块注册（ModuleMeta）
    │   ├── <module>/components/ # 该模块专属组件
    │   ├── <module>/hooks/      # 该模块专属 hooks
    │   ├── types.ts             # 渲染层扩展类型（ModuleMeta）
    │   └── index.ts             # MODULES 注册表
    └── styles/global.css
```

### 文件放置决策表

| 内容 | 放哪里 |
|---|---|
| 主/渲染进程共用的类型 | `src/shared/types/` |
| 跨模块复用的 UI | `src/renderer/src/components/ui/` |
| 图标 | `src/renderer/src/components/icons/` |
| 全局状态（主题等） | `src/renderer/src/providers/` |
| 某模块专属的组件/hooks/页面 | `src/renderer/src/features/<module>/` |
| 主进程窗口/服务逻辑 | `src/main/`（按职责拆文件，勿堆在 index.ts） |

## 2. 新增模块 / 功能的标准流程

1. **建目录**：`src/renderer/src/features/<module>/`，导出 `ModuleMeta`（含 `renderItem` 自定义内容）
2. **登记**：在 `src/renderer/src/features/index.ts` 的 `MODULES` 注册表登记
3. **数据**：需要主进程能力时，在 `src/main/ipc/handlers/<module>.ts` 注册 handler，
   类型放 `src/shared/types/`，在 `shared/types/preload.ts` 的 `YolenApi` 上声明方法，
   `src/preload/api.ts` 实现（`satisfies YolenApi` 双向校验），渲染层通过 `window.yolen` 调用
4. **驱动**：模块依赖 npm 驱动包时（DB/MQ/K8s），在 `src/main/drivers/registry.ts` 登记
   「驱动→官方包+版本范围」映射，运行时 `ensureDriver()` 按需直装到 `userData/drivers/`，
   **禁止把驱动打进安装包**（electron-builder.yml 已 `!drivers/**`）；
   版本范围维护策略见第 3 节「驱动运行时直装」
5. **验证门禁**（必须全绿才能算完成）：
   ```
   npm run typecheck   # TypeScript 类型检查，零错误
   npm run lint        # ESLint 无 error（warnings 尽力清零）
   npm run build       # 构建通过
   npm run css:audit   # 动了 styles/ 之后必跑：死选择器 / 注释吞规则 / 跨分片重复 / 乱码注释
   ```
6. **交付前自审**：对照第 5 节「防返工编码守则」逐条自查（§5.8 清单）——
   **这是把"写完再复盘返工"变成"一次写对"的关键一步，缺一不可**

## 3. 编码守则

- **复用优先**：先查 `components/ui`、`components/icons`、`providers`、`hooks/`、`utils/`、
  `shared/`（含 `shared/utils` 的 ENC_PREFIX / buildQueryString / detectJsonFormat）有没有现成的；
  通用组件必须下沉到共享层，禁止在业务代码里重复实现
- **共享类型单一来源**：跨进程类型必须定义在 `shared/types`，禁止两端各写一份
- **不重复造轮子**：能用成熟库（xterm.js / ssh2 / 官方驱动包 / electron 内置）就用，不手写轮子
- **依赖归类（直接决定安装包体积，别改错）**：electron-builder 会把 `dependencies` +
  `optionalDependencies` 整个复制进 asar（`files` 白名单管不到 node_modules）。因此：
  - **仅渲染层使用、已被 Vite 打进 `out/renderer` 的库一律放 devDependencies**
    （react / react-dom / @xterm/* / @codemirror/* / @uiw/react-codemirror / socket.io-client 等）
    ——放 dependencies 等于在 asar 里再存一份同样代码（实测白占 ~13MB）
  - **`dependencies` 只保留主进程运行时 require 的包**：目前是 ssh2 / tar / semver
    （经 `lazyRequire` 动态 require，rollup 无法静态打包，必须留在 asar）
  - **驱动一律不放 dependencies / optionalDependencies**（含 mssql）：
    全部走运行时直装，`optionalDependencies` 会绕过这条底线
- **驱动运行时直装**：驱动一律运行时按需从官方 npm 安装（`main/drivers/install.ts`，含 sha512 校验），
  不预打包、不引入体积；驱动版本用 `registry.ts` 的 semver 范围锁定，只升不降。
  版本策略细则：
  - **单一事实源**：`registry.ts` 的 semver 范围必须与 `package.json` 的
    devDependencies 同步维护——本地开发用的类型/版本与运行时
    直装的驱动保持同一版本族，避免"本地类型是 A 版本、运行时装的是 B 版本"错位
  - **只升不降**：范围只允许升级（新驱动能力 / 上游安全与兼容性修复需要时），禁止回退；
    下载时取满足范围的官方最高版本（`install.ts` 行为）
  - **只用官方包**：禁止锁定精确版本号、禁止 fork / 魔改官方包——驱动质量与更新跟随上游
- **模块化内聚**：模块间不得互相 import 内部实现；跨模块能力通过注册表 / shared 类型 / IPC 交互
  （已有范例：terminal 的 parseLog 联动 api-client 复现请求，走共享类型 + 模块事件）
- **类型安全**：严格模式（strict）已开启，禁止 `any` 绕过；IPC 通道要有类型定义
- **格式统一**：提交前跑 `npm run format`（Prettier）
- **更新日志**：发版前按 `docs/CHANGELOG.md` 规范更新根目录 `CHANGELOG.md`——
  概要描述功能（不写实现细节），格式为「标题 + 引用块 + 分节要点」
- **安全底线**：保持 `contextIsolation: true` + `sandbox: true` + CSP（生产禁 unsafe-inline）；
  不因实现便利降低安全
- **产品方向（产品底线，必须遵守）**：开发前参考 `docs/PRODUCT.md`（详细蓝图/路线图）。
  以下底线直接约束编码决策：
  - **联动护城河**：跨模块工作流打通是核心卖点（终端日志→复现 API 已落地）。
    新功能优先考虑与现有模块的联动（走 shared 类型 + 事件），而不是孤立堆功能
  - **轻量 + 秒开**：控制依赖体积，避免引入重型库（大依赖用 `React.lazy` 按需加载、
    驱动运行时直装）；查询/渲染设上限防冻结（SQL 1000 行、表格 500 行、BLOB 64KB 截断）
  - **统一配置**：连接/凭据/环境变量集中存储、统一加密（safeStorage），一套配置处处可用
  - **每模块交付前自问**：「它比 VS Code + 对应插件强在哪？」强在联动/轻量/统一，不深不做

## 4. 禁止事项

- ❌ 把业务逻辑堆进 `main/index.ts` 或 `App.tsx`
- ❌ 在 `shared/` 引入 React / Electron（破坏共享层纯净性）
- ❌ 内联 SVG 图标（用 `components/icons/`）
- ❌ 复制粘贴代码造成重复实现（必须抽取复用）
- ❌ 未通过 typecheck / lint / build 就交付
- ❌ 凭据明文持久化、静默明文回退（见 5.3）
- ❌ 逐 chunk `toString('utf8')` 解码流式数据、先全量缓冲再截断响应体（见 5.1）
- ❌ 无限 append 的列表、逐键全量持久化、每块一条 IPC（见 5.5）

## 5. 防返工编码守则（新增功能前必读，交付前逐条自查）

> 来源：2026-08 全模块代码审查（四大模块 + 基础设施，已修复 63 项 + 安全根因治理）。
> 每条规则附「案例」= 审查中发现过的真实缺陷。写代码时对照本节，一次到位。

### 5.1 数据流与解码

- **流式解码**：按块到达的文本流（SSH 输出、SSE、WS 帧、文件流）必须用 `StringDecoder`
  （node:string_decoder）或 `TextDecoder` 流式模式跨块解码。
  ❌ 禁止 `chunk.toString('utf8')` 逐块独立解码。
  案例：ssh.ts 逐 chunk 解码致中文分块边界乱码（P1）。
  ```ts
  import { StringDecoder } from 'node:string_decoder';
  const decoder = new StringDecoder('utf8');
  stream.on('data', (d: Buffer) => emit(target, id, 'data', decoder.write(d)));
  stream.on('end', () => decoder.end());
  ```
- **进度/推送事件节流**：按块触发的进度事件（SFTP 进度、长输出）必须节流（≤10 次/秒），
  **结束事件必须保证送达**（100% / closed / done）。
  案例：SFTP fastPut 每 ~64KB 块一条 IPC，1GB 文件 ≈1.6 万条 IPC + 渲染层 1.6 万次 setState（P2）。
- **响应体流式读取 + 上限**：用 `body.getReader()` 流式读，累计超上限即 abort；
  ❌ 禁止 `await response.arrayBuffer()` 全量缓冲后再截断（案例：api.ts 大响应 OOM，P1）。

**大小上限速查**：HTTP 响应体 10MB（截断标记）｜SSE 单连接输出 1MB｜管理 API 响应 1MB｜
命令字符串 4KB｜普通字符串 1MB｜凭据密文 1.4MB｜SQL 5MB｜SFTP 写文本 2MB｜单元格/BLOB 64KB 截断标记。

### 5.2 IPC 通道（每个 handler 必过 5 项）

> 全局可信来源守卫（trust.ts）只解决"谁在调"，不解决"传了什么"。每个 handler 必须自校验参数。

| # | 校验项 | 规则 |
|---|---|---|
| 1 | 类型 | typeof / `Number.isFinite` 校验，非预期类型直接拒绝 |
| 2 | 长度上限 | 按上表速查（命令 4KB、普通 1MB、凭据密文 1.4MB、SQL 5MB…） |
| 3 | 数值范围 | port 1-65535；行/列/计数 clamp；NaN 防护（先 `Number.isFinite` 再 Math.round） |
| 4 | 白名单 | 枚举参数（kind/op/type/authType）必须白名单 Set 校验 |
| 5 | 结构 | 对象参数校验关键字段形状（至少非空 + 必要字段存在） |

**IPC handler 模板**（照抄改参数即可）：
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

- **加密落盘**：密码/token/私钥一律 `window.yolen.encryptSecret`（`security:encrypt-secret`，
  safeStorage，`enc:` 前缀）；❌ 禁止明文持久化（localStorage / userData 文件 / 导出文件 / 日志）。
- **加密可用性告警**：保存凭据前查 `window.yolen.isEncryptionAvailable()`，不可用时展示
  `components/ui/EncryptionWarning`，❌ 禁止静默明文回退（案例：Linux 无 keyring 静默明文落盘，P2）。
- **解密只在主进程 + key 白名单**：渲染层不接触已存密文的明文；解密 handler 按用途 key 白名单
  （如 `DECRYPT_ALLOWED_KEYS`）；新增读回密文场景先评估能否主进程内解析。
- **错误脱敏**：连接类错误统一 `friendlyDbError(error, kind)`（内部 `//user:pass@` → `//***@`），
  ❌ 禁止裸 `messageOf` 透传驱动错误（案例：ops.ts/meta.ts 曾不一致，P2）；
  fetch 失败解包 `error.cause`（`fetch failed` 无信息量）。
- **渲染安全**：❌ `dangerouslySetInnerHTML` / `eval` / `new Function` / `innerHTML` 注入；
  远端数据（API 响应、SSH 输出、MQ 消息体）一律文本渲染；远端文本进提示条/标题前剥转义序列
  （CSI `\x1b\[[0-9;?]*[ -/]*[@-~]`、OSC `\x1b\][\s\S]*?(\x07|\x1b\\)`）；
  用户可控正则执行前做长度（≤200）+ 危险模式校验（防 ReDoS 冻结主线程）；
  生产 CSP 禁 `script-src 'unsafe-inline'`（dev 由 electron.vite.config.mts 的 strict-csp 构建插件分离）。

### 5.4 异步与生命周期

- **代际守卫**：可能乱序返回的异步（查询/加载/重连/轮询）必须有 `requestSeq`/generation，
  只接受最新代际响应，❌ 禁止旧响应覆盖新状态（案例：useRedisKey 加载竞态，P2；正例 useQueryView）。
- **并发串行化**：并发创建/连接/重连同一 id 必须串行化（pending Map）或代际校验，
  旧实例被替换前显式释放（案例：SSH 并发 connect 孤儿化旧 client，keepalive 泄漏，P2）。
- **断开/销毁补发状态事件**：主动断开必须补发状态事件（如 `exit`）让 UI 同步，且先摘监听再销毁
  （案例：SSH_DISCONNECT 不推 exit 致会话视图卡"已连接"，P2）。
- **重连退避**：自动重连 = 指数退避（2s→4s→8s…封顶 30s）+ 连续失败 N 次停止 +
  重连成功瞬间检查 `if (userClosed || dead) { void next.close(); return; }`。
- **全局清理**：长连接在窗口销毁（`web-contents-created` + `destroyed` 挂钩）与
  `app.on('before-quit')` 统一清理；preload 的 `onXxxEvent` 返回的取消订阅函数必须调用。

### 5.5 防写放大与性能

- **编辑持久化防抖**：编辑类操作触发持久化必须防抖（≥300ms，抽 `useDebouncedPersist` 复用），
  ❌ 禁止逐键全量序列化+加密+双写+事件广播（案例：SSE/GraphQL 表格逐键全量加密写盘，P2）。
- **列表设上限**：实时消息/日志列表必须裁剪（默认 1000 条，`prev.slice(-MAX)`），
  ❌ 禁止无限 append 的 state 数组。
- **IPC 聚合**：高频小事件（终端逐键输入、逐 chunk 输出）先聚合（rAF / 合并小 chunk）再发。
- **大数据不过 IPC 整块传**：大文件/大单元格经主进程流式处理；BLOB 过 IPC 前截断为
  `[BLOB 已截断: N bytes]` 标记；SQL 结果分页拉取。

### 5.6 复用与单一事实源

- **先查后写**：新能力依次检查 `components/ui` → `components/icons` → `hooks/` → `utils/` →
  `shared/` → 各 feature 已有实现（KeyValueTable / ensureConnected / useApiSend 等）。
- **跨模块能力走共享通道**：通用能力（加密 `security:*`、存储 `store:*`）走共享通道；
  ❌ 禁止业务模块借用他模块命名的 IPC 通道（案例：SSH/MQ 曾借用 `db:encrypt-secret`，P3）。
  模块交互走 shared 类型 + 事件（如 terminal parseLog ↔ api-client 联动）。
- **类型单一来源**：跨进程类型定义在 `shared/types`；**新增 preload 方法必须在
  `shared/types/preload.ts` 的 `YolenApi` 上声明**——`renderer/src/env.d.ts` 的 `window.yolen`
  只引用 `YolenApi`，`preload/api.ts` 以 `satisfies YolenApi` 双向校验（缺方法 / 多方法 / 签名
  不符均编译报错），两端不再各写一份方法清单；
  常量单一来源（IpcChannels / STORE_ALLOWED_KEYS / ENC_PREFIX 在 shared/utils）。

### 5.7 错误处理与 UX

- 所有异步路径 catch 且返回结构化 `{ ok: false, error }`，❌ 禁止吞错
  （emit 前确认目标存在——案例：SSE 校验失败时 emit 被静默丢弃致面板卡"连接中"，P2）。
- 错误文案给用户可操作的提示（"驱动未安装，请先下载" 优于原始堆栈）；服务端堆栈
  （Jolokia/Java 异常）清洗首行 + 截断（≤120 字符）。
- 危险操作（删除/清空/覆盖/写操作）必须有确认弹窗或明确提示。

### 5.8 交付自审清单（完成功能前逐条过）

- [ ] typecheck / lint / build 全绿
- [ ] IPC 5 项校验已过（5.2）
- [ ] 凭据加密链路完整、错误脱敏、日志无密钥（5.3）
- [ ] 流式解码 / 节流 / 响应体上限（5.1）
- [ ] 异步代际守卫、连接无泄漏、断开有事件、重连有退避（5.4）
- [ ] 无逐键持久化、无无限列表、IPC 有聚合（5.5）
- [ ] 复用检查通过、无重复实现、新增 preload 方法已在 `YolenApi` 声明（5.6）
- [ ] 纯函数已补 vitest 单测（与源码同目录 `*.test.ts`）
- [ ] 危险操作有确认、错误提示可操作（5.7）
- [ ] 已按 `docs/CHANGELOG.md` 规范更新 CHANGELOG.md

## 6. 文档地图（docs/ 目录）

| 文档 | 用途 | 何时读 |
|---|---|---|
| **本文件 AGENTS.md** | 编码规范 + 产品底线 + 防返工守则（自包含） | **每次干活前**（自动加载） |
| `docs/PRODUCT.md` | 产品蓝图与路线图（模块能力矩阵、跨模块联动闭环、二期方向） | **新增功能/模块方向前必读**（对照蓝图，避免做偏） |
| `docs/CHANGELOG.md` | 更新日志格式规范 + 版本历史 | 发版前 |
| `docs/RELEASE.md` | 发版 SOP（构建/清单/Gitee 上传） | 发版时 |

> 干活只需读本文件；新增功能前加读 `docs/PRODUCT.md`（对照蓝图）。
> 其余为流程/历史类参考文档，不合并进本文件——它们会持续演进/增长，塞进自动加载
> 文件只会让 AGENTS.md 膨胀并频繁变动；本文件只保留**可执行规则**。
> 安全底线（凭据加密/脱敏/渲染安全/生产 CSP）已内联于 §5.3，无需单独安全文档。
