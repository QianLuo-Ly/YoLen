# AGENTS.md — YoLen 项目开发规范

> 本文件是**最高优先级的编码约束**。所有功能开发必须遵守以下规范：
> 架构分层、文件放置、代码质量门禁，缺一不可。**不能只为实现功能而牺牲代码质量。**

## 1. 架构分层（文件必须放在该在的位置）

```
src/
├── shared/          # 主/渲染进程共享（纯数据，禁止依赖 React / Electron）
│   └── types/       #   共享类型：ModuleKey / DbKind / MqKind / IpcChannels / ThemeMode 等
├── main/            # Electron 主进程（Node 环境）
│   ├── index.ts     #   生命周期入口（尽量薄，只做启动编排 + 异常兜底）
│   ├── window.ts    #   窗口工厂
│   ├── drivers/     #   运行时驱动管理（registry.ts 驱动→官方包映射 / install.ts 按需直装 / loader.ts 加载）
│   └── ipc/         #   IPC 注册中心
│       ├── index.ts #     注册中心（先装 trust.ts 可信来源守卫）
│       └── handlers/ #    业务 handler：db/ / mq/ 为子目录（按职责拆分），其余一模块一文件（api / sse / websocket / ssh / k8s / store / updater / bg）
├── preload/         # contextBridge 桥接
│   ├── api.ts       #   API 定义（受 shared 类型约束，window.yolen 分组）
│   └── index.ts     #   桥接入口
└── renderer/src/    # React 渲染进程（浏览器环境）
    ├── main.tsx     #   挂载入口
    ├── App.tsx      #   应用壳（布局 + 顶层状态）
    ├── app/         #   布局组件（TopNav / Sidebar / ModuleContent）
    ├── components/
    │   ├── icons/   #   SVG 图标库（全项目复用，禁止在业务代码里内联 svg）
    │   └── ui/      #   通用 UI（Card / EmptyState / Modal / Select / Switch…，跨模块复用）
    ├── providers/   #   全局上下文（ThemeProvider…）
    ├── hooks/       #   全局通用 hooks
    ├── utils/       #   通用工具（不含业务）
    ├── features/    #   业务模块（feature-based，一模块一目录）
    │   ├── terminal/    #   终端：SSH 远程终端 + SFTP + 日志联动（本地 shell 规划中，parseLog.ts）
    │   ├── database/    #   数据库：7 类型 + SQL 控制台 + 表数据/Redis/Mongo/ES 视图
    │   ├── api-client/  #   API 客户端：HTTP / WS / SSE / Socket.IO / GraphQL / 压测 / 代码生成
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
   类型放 `src/shared/types/`，`src/preload/api.ts` 暴露，渲染层通过 `window.yolen` 调用
4. **驱动**：模块依赖 npm 驱动包时（DB/MQ/K8s），在 `src/main/drivers/registry.ts` 登记
   「驱动→官方包+版本范围」映射，运行时 `ensureDriver()` 按需直装到 `userData/drivers/`，
   **禁止把驱动打进安装包**（electron-builder.yml 已 `!drivers/**`）；
   版本范围维护策略见第 3 节「驱动运行时直装」
5. **验证门禁**（必须全绿才能算完成）：
   ```
   npm run typecheck   # TypeScript 类型检查，零错误
   npm run lint        # ESLint 无 error（warnings 尽力清零）
   npm run build       # 构建通过
   ```

## 3. 编码守则

- **复用优先**：先查 `components/ui`、`components/icons`、`providers` 有没有现成的；
  通用组件必须下沉到共享层，禁止在业务代码里重复实现
- **共享类型单一来源**：跨进程类型必须定义在 `shared/types`，禁止两端各写一份
- **不重复造轮子**：能用成熟库（xterm.js / ssh2 / 官方驱动包 / electron 内置）就用，不手写轮子
- **驱动运行时直装**：驱动一律运行时按需从官方 npm 安装（`main/drivers/install.ts`，含 sha512 校验），
  不预打包、不引入体积；驱动版本用 `registry.ts` 的 semver 范围锁定，只升不降。
  版本策略细则：
  - **单一事实源**：`registry.ts` 的 semver 范围必须与 `package.json` 的
    devDependencies / optionalDependencies 同步维护——本地开发用的类型/版本与运行时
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
- **安全底线**：保持 `contextIsolation: true` + `sandbox: true` + CSP；不因实现便利降低安全
- **产品方向**：开发前参考 `docs/PRODUCT.md`（跨模块联动 / 轻量 / 统一配置），
  每个功能自问「它比 VS Code + 插件强在哪」

## 4. 禁止事项

- ❌ 把业务逻辑堆进 `main/index.ts` 或 `App.tsx`
- ❌ 在 `shared/` 引入 React / Electron（破坏共享层纯净性）
- ❌ 内联 SVG 图标（用 `components/icons/`）
- ❌ 复制粘贴代码造成重复实现（必须抽取复用）
- ❌ 未通过 typecheck / lint / build 就交付
