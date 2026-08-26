# YoLen · 一站式开发者工具箱

把终端、数据库客户端、API 调试工具整合进一个桌面应用，**少装软件**、减少开发过程中频繁切换软件。

> **当前状态：多模块可用** —— 终端 / 数据库 / API 客户端 / 消息队列 / K8s / 设置六大模块均已落地，
> 驱动运行时按需下载，已打通「终端日志 → 一键复现 API 请求」跨模块联动闭环。

## 界面预览

| 终端（SSH + SFTP） | 数据库（9 类型） |
|---|---|
| ![终端](docs/screenshots/SSH.png) | ![数据库](docs/screenshots/DataSources.png) |

| API 客户端 | 消息队列 |
|---|---|
| ![API 客户端](docs/screenshots/Api_Test.png) | ![消息队列](docs/screenshots/MQ.png) |

| 设置 |
|---|
| ![设置](docs/screenshots/Setting.png) |

## 技术栈

- **Electron 43**（跨平台：Windows / macOS / Linux）
- **React 19 + TypeScript 5.9**
- **electron-vite 5 + Vite 7**（开发/构建）
- **electron-builder 26**（打包 .exe / .dmg）

## 快速开始

```bash
npm install        # 安装依赖
npm run dev        # 启动开发模式（自动打开应用窗口）
```

## 常用脚本

| 命令 | 说明 |
|---|---|
| `npm run dev` | 开发模式（热更新） |
| `npm run build` | 构建产物到 `out/` |
| `npm run start` | 预览构建产物（electron-vite preview） |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run lint` | ESLint 代码规范检查（flat config） |
| `npm run format` | Prettier 统一代码格式 |
| `npm run build:win` | 打包 Windows 安装包（.exe，NSIS 安装版） |
| `npm run build:mac` | 打包 macOS（.dmg，x64 + arm64） |
| `npm run build:linux` | 打包 Linux（AppImage） |
| `npm run pack` | 仅生成未打包的目录（快速验证） |

## 目录结构

```
src/
├── shared/                    # 主进程与渲染进程共享（纯数据，不依赖 React/Electron）
│   └── types/                 #   ModuleKey / DbKind / MqKind / IpcChannels / 各模块类型
├── main/                      # Electron 主进程
│   ├── index.ts               #   生命周期入口（启动编排 + 异常兜底）
│   ├── window.ts              #   窗口工厂（BrowserWindow 配置集中管理）
│   ├── drivers/               #   运行时驱动管理（registry 映射 / install 按需直装 / loader 加载）
│   └── ipc/
│       ├── index.ts           #   IPC 注册中心（可信来源守卫 + handler 挂载）
│       └── handlers/          #   业务 handler：db/ / mq/ 为子目录（按职责拆分），其余一模块一文件（api / sse / websocket / ssh / k8s / store / updater / bg）
├── preload/
│   ├── api.ts                 #   暴露给渲染进程的 API 定义（受 shared 类型约束）
│   └── index.ts               #   contextBridge 桥接入口
└── renderer/                  # React 渲染进程
    ├── index.html
    └── src/
        ├── main.tsx           #   挂载入口
        ├── App.tsx            #   应用壳：顶栏（TopNav）+ 侧栏 + 内容区布局 + 模块/条目选中状态
        ├── app/               #   布局组件：TopNav / Sidebar / ModuleContent
        ├── components/        #   通用可复用组件
        │   ├── icons/         #     SVG 图标库（Terminal / Database / Api / Settings…）
        │   └── ui/            #     基础 UI：Card / EmptyState / Modal / Select / Switch / ViewSuspense（懒加载占位）
        ├── features/          #   业务模块（feature-based，一模块一目录）
        │   ├── terminal/      #     终端：SSH 远程终端 + SFTP + 日志联动（本地 shell 规划中）
        │   ├── database/      #     数据库：9 类型 + SQL 控制台 + 多视图
        │   ├── api-client/    #     API 客户端：HTTP / WS / SSE / Socket.IO / GraphQL 等
        │   ├── mq/            #     消息队列：RabbitMQ / Kafka / ActiveMQ
        │   ├── k8s/           #     Kubernetes 浏览与日志
        │   ├── settings/      #     设置模块
        │   ├── types.ts       #     ModuleMeta（共享定义 + UI 扩展）
        │   └── index.ts       #     MODULES 注册表：新增模块在此登记即可接入导航
        └── styles/global.css  #   全局主题（深浅跟随系统）
```

**新增业务模块三步**：① 在 `features/` 下建目录导出 `ModuleMeta`；② 在 `features/index.ts` 登记；
③ 左侧导航与内容区自动接入，无需改动应用壳代码。需要主进程能力时，handler 放
`main/ipc/handlers/`，类型放 `shared/types/`，preload 暴露（详见 AGENTS.md）。

## 轻量启动（低内存占用）

开发工具是「随时要开」的场景，YoLen 在启动与常驻内存上做了针对性设计：

- **模块级懒加载**：终端 / 数据库 / API / MQ / K8s / 设置六大模块的重组件（会话视图、面板、
  编辑器、弹窗）全部按需加载，启动只解析应用壳 + 当前模块代码——主 bundle 仅约 **150KB**，
  xterm / codemirror 等大依赖不用不下载
- **数据防爆**：SQL 查询行数上限 1000、表格渲染上限 500 行、API 历史上限 50 条、
  Redis SCAN 分页，杜绝大表/大响应冻结内存
- **驱动不预装**：DB / MQ / K8s 驱动不进安装包，首次使用时按需直装（见下节）

## 驱动按需下载

DB / MQ / K8s 模块使用的 npm 驱动**不随安装包分发**（安装包体积小），首次使用时按需从
官方 npm registry 下载到 `userData/drivers/`（含 sha512 完整性校验），可配置
`YOLEN_NPM_REGISTRY` 指向内网镜像。已支持：MySQL / PostgreSQL / Redis / MongoDB /
Elasticsearch / SQL Server / ClickHouse / MariaDB / SQLite / RabbitMQ / Kafka / ActiveMQ / K8s 客户端。

## 模块路线图

- [x] **终端**：SSH 交互终端（xterm.js + ssh2）+ SFTP 文件管理 + 服务器监控
- [x] **数据库**：MySQL / MariaDB / PostgreSQL / Redis / MongoDB / Elasticsearch / SQL Server / ClickHouse / SQLite、SQL 编辑器、结果表格
- [x] **API 客户端**：HTTP / WebSocket / SSE / Socket.IO / GraphQL、压测、代码生成、历史收藏、curl 导入导出
- [x] **消息队列**：RabbitMQ / Kafka / ActiveMQ 连接与收发、交换机/队列管理（管理操作仅 RabbitMQ）
- [x] **K8s**：kubeconfig 上下文、Pod / Deployment / Service / 日志、删除 Pod
- [x] **设置**：外观（浅/深/跟随系统）、代理、字体、关于、更新日志
- [x] **跨模块联动**（核心亮点）：终端日志解析 → 一键带参复现 API 请求
- [ ] 下一步候选：本地终端（node-pty）、终端日志 → 查库定位、集合共享与团队协作、更多联动闭环

## 环境要求

- Node.js ≥ 20.19（开发机当前使用 node 26 LTS 分支）
- npm ≥ 10（npm 26 需先 `npm approve-scripts esbuild electron-winstaller` 放行构建脚本）
- Windows 打包：Windows 10+；macOS 打包需在 Mac 上执行（或 CI）

## 打包发布

### 快速打包（Windows 为例）

```bash
npm run clean       # 清理 out/ 与 dist/ 旧产物
npm run typecheck   # 质量门禁：TypeScript 类型检查
npm run lint        # 质量门禁：ESLint
npm run build:win   # 构建并打包 Windows 安装包（NSIS）
```

### 各平台命令与产物

| 命令 | 执行环境 | 产物（`dist/` 下） |
|---|---|---|
| `npm run build:win` | Windows 10+ | `YoLen-<版本>-setup.exe`（NSIS 安装版） |
| `npm run build:mac` | 仅限 macOS | `YoLen-<版本>-<x64/arm64>.dmg` |
| `npm run build:linux` | Linux | `YoLen-<版本>-<arch>.AppImage` |
| `npm run pack` | 任意 | `win-unpacked/`（免安装目录，快速验证） |

### 注意事项

- **macOS 打包必须在 Mac 上执行**（electron-builder 不支持跨平台交叉打包）
- **Electron 复用本地构建**：已配置 `electronDist: node_modules/electron/dist`，打包直接复制本机 Electron，无需联网下载（升级 electron 版本后需重新 `npm install`）
- **重装依赖时**：`npm install` 下载 Electron 二进制走 `.npmrc` 配置的 npmmirror 镜像（本机配置，不入库）：
  ```
  electron_mirror=https://npmmirror.com/mirrors/electron/
  electron_builder_binaries_mirror=https://npmmirror.com/mirrors/electron-builder-binaries/
  ```
- **驱动不进安装包**：DB / MQ / K8s 驱动首次使用时按需下载，安装包保持轻量
- 构建中间产物在 `out/`，安装包在 `dist/`，两者均已 git 忽略

## 更新日志

各版本功能变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 相关文档

- [docs/PRODUCT.md](docs/PRODUCT.md)：产品定位与设计原则（开发前必读）
- [docs/RELEASE.md](docs/RELEASE.md)：**发版 SOP**（如何打包发版，让已安装的低版本用户检查到更新）
