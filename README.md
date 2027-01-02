# YoLen · 一站式开发者工具箱

把终端、数据库客户端、API 调试工具整合进一个桌面应用，**少装软件**、减少开发过程中频繁切换软件。

> **当前状态（v1.10.10）** —— 终端 / 数据库 / API 客户端 / 消息队列 / 设置五个模块可用，
> 驱动运行时按需下载；跨模块联动已打通两条闭环：**终端日志 → 复现 API 请求**、
> **日志行定位值 → SQL 控制台预填**。

## 界面预览

| 终端（SSH + SFTP） | 数据库（15 类型） |
|---|---|
| ![终端](docs/screenshots/SSH.png) | ![数据库](docs/screenshots/DataSources.png) |

| API 客户端 | 消息队列 |
|---|---|
| ![API 客户端](docs/screenshots/Api_Test.png) | ![消息队列](docs/screenshots/MQ.png) |

| 设置 |
|---|
| ![设置](docs/screenshots/Setting.png) |

## 技术栈

- **Electron 43**（Windows / macOS / Linux）
- **React 19 + TypeScript 5.9**
- **electron-vite 5 + Vite 7**（开发/构建）
- **electron-builder 26**（打包 .exe / .dmg / AppImage）
- **Vitest 4**（单测，`pnpm test`）

## 快速开始

```bash
pnpm install       # 安装依赖（postinstall 自动补齐 Electron 二进制）
pnpm run dev       # 启动开发模式（热更新）
```

## 常用脚本

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 开发模式（热更新） |
| `pnpm build` | 构建产物到 `out/` |
| `pnpm start` | 预览构建产物（electron-vite preview） |
| `pnpm typecheck` | TypeScript 类型检查（node + web 两套 tsconfig） |
| `pnpm test` | 跑单元测试（Vitest） |
| `pnpm lint` | ESLint 检查（flat config） |
| `pnpm css:audit` | 样式体检：死选择器 / 注释吞规则 / 跨分片重复 / 乱码注释 |
| `pnpm format` | Prettier 统一格式 |
| `pnpm clean` | 清理 `out/` 与 `dist/` |
| `pnpm pack` | 仅生成未打包目录（快速验证） |
| `pnpm build:win` / `build:mac` / `build:linux` | 分平台打包 |
| `pnpm release` | 打包 + 生成更新清单（发版用，见 `docs/RELEASE.md`） |

## 能力一览

| 模块 | 能力 |
|---|---|
| **终端** | SSH 交互终端（xterm.js + ssh2）、多会话标签页、SFTP 文件管理（上传/下载/编辑/拖拽）、服务器监控、TOFU 主机指纹校验、跳板机、`-L`/`-R`/`-D` 端口转发、断线指数退避自动重连、日志解析 → 复现 API 请求 |
| **数据库** | **15 类型**：MySQL / MariaDB / Doris / TiDB / OceanBase / PostgreSQL / Oracle / 达梦 DM8（Beta）/ SQL Server / ClickHouse / SQLite / Redis / MongoDB / Elasticsearch / InfluxDB（Flux）；树形浏览、SQL / Flux 控制台（可中断长查询）、表数据编辑、Redis / Mongo / ES / 时序测量视图、DDL、建库、导出 CSV/SQL/JSON、CSV·Excel 导入、表数据转 API、**经 SSH 隧道连内网库** |
| **API 客户端** | HTTP / WebSocket / SSE / Socket.IO / GraphQL、Cookie 自动管理、前置后置脚本（沙箱执行）、变量提取、OpenAPI 导入、断言、压测、代码生成、历史与集合、curl 导入导出 |
| **消息队列** | RabbitMQ / Kafka / ActiveMQ / RocketMQ（5.x gRPC Proxy）连接与收发、交换机/队列/绑定管理（RabbitMQ）、消费预览、Kafka 消费组与位点管理、RocketMQ ACL · gRPC SSL · SSH 隧道 · 延迟消息与 Tag |
| **设置** | 外观（浅/深/跟随系统）、字体、HTTP 代理（主进程统一出网）、**驱动管理**（安装状态与范围内新版本、单个/批量更新、官方源与国内镜像切换）、配置导出导入（含 Postman、ssh_config 导入）、关于、更新日志 |

**跨模块联动**（核心差异点，插件组合做不到）：

- 终端日志右键 → 提取 traceID/请求参数 → 一键带参复现 API 请求
- 日志行内的 ID / traceID → 一键带进 SQL 控制台，目标库优先选中同一主机的连接
- `Ctrl+K` 全局搜索：直达模块 / 连接 / 数据表 / 已保存请求

## 轻量启动（低内存占用）

开发工具是「随时要开」的场景，YoLen 在启动与常驻内存上做了针对性设计：

- **模块级懒加载**：重组件（会话视图、面板、编辑器、弹窗）全部 `React.lazy` 按需加载，
  启动只解析应用壳 + 当前模块代码——主 bundle 约 **155KB**，xterm / codemirror 等大依赖不用不下载
- **数据防爆**：SQL 查询行数上限 1000、表格渲染上限 500 行、API 历史上限 50 条、
  Redis SCAN 分页、BLOB 64KB 截断，杜绝大表/大响应冻结内存
- **驱动不预装**：DB / MQ 驱动不进安装包，首次使用时按需直装

## 驱动按需下载

DB / MQ 使用的 npm 驱动**不随安装包分发**，首次使用时从官方 npm registry 下载到
`userData/drivers/`（含 sha512 完整性校验）；设置页「驱动管理」可查看安装状态、更新到范围内
最新版本，官方源连不上时可一键切到国内镜像，也可用环境变量 `YOLEN_NPM_REGISTRY` 指向内网镜像。
驱动版本范围锁定在 `src/main/drivers/registry.ts`，只升不降、只用官方包。

## 目录结构

```
src/
├── shared/          # 主/渲染进程共享（纯数据，不依赖 React/Electron）
│   ├── types/       #   ModuleKey / DbKind / MqKind / IpcChannels / 各模块类型
│   └── utils.ts     #   ENC_PREFIX / buildQueryString / messageOf …
├── main/            # Electron 主进程
│   ├── index.ts     #   生命周期入口（尽量薄）
│   ├── drivers/     #   驱动运行时管理（registry / install / loader）
│   └── ipc/         #   handlers/：db · mq · ssh 为子目录，其余一模块一文件
├── preload/         # contextBridge 桥接（api.ts 受 shared 类型约束）
└── renderer/src/
    ├── App.tsx      # 应用壳（布局 + 顶层状态）
    ├── app/         # TopNav / Sidebar / ModuleContent
    ├── components/  # icons/（SVG 图标库）· ui/（通用组件）
    ├── providers/ hooks/ utils/
    ├── features/    # 业务模块：terminal · database · api-client · mq · settings
    └── styles/      # global.css（18 个分片 @import 汇总）
```

**新增模块三步**：① `features/` 下建目录导出 `ModuleMeta`；② 在 `features/index.ts` 登记；
③ 导航与内容区自动接入。需要主进程能力时按 `AGENTS.md` §2 的流程走。

## 打包与发布

```bash
pnpm run release -- --notes "本次更新说明"   # 打包 Windows 安装包 + 生成 version.json
```

完整发版流程（GitHub 主通道 / Gitee 备用附件、清单双仓同步、验证步骤）见 **[docs/RELEASE.md](docs/RELEASE.md)**。

要点：macOS 打包必须在 Mac 上执行；`electronDist` 复用本机 Electron 无需联网；
镜像配置写在本地 `.npmrc`（不入库）：`registry` 直接生效，`electron_mirror` 由
`scripts/electron-install.mjs`（postinstall）读取后以 `ELECTRON_MIRROR` 交给 Electron 下载
（pnpm 12 不再把自定义 npmrc 项注入 `npm_config_*` 环境变量）；electron-builder 的二进制镜像
请另设环境变量 `ELECTRON_BUILDER_BINARIES_MIRROR`。

## 环境要求

- **Node.js ≥ 22.19**（`package.json` 的 `engines`，开发机当前 node 22.22）
- **pnpm ≥ 12**（`packageManager` 锁定 pnpm@12.28.0；首次 `pnpm install` 由 postinstall
  自动补齐 Electron 二进制）。依赖的安装脚本白名单统一在 `pnpm-workspace.yaml` 的 `allowBuilds`：
  `esbuild` / `electron-winstaller` / `oracledb` / `protobufjs` 放行，
  `ssh2` / `cpu-features` 显式拒绝（不编译原生绑定，保持纯 JS 回退）
- Windows 打包需 Windows 10+；macOS 打包需 macOS（不支持交叉打包）

## 文档

| 文档 | 用途 |
|---|---|
| **[AGENTS.md](AGENTS.md)** | 开发规范（架构分层 / IPC 校验 / 安全 / 防返工守则）——**改代码前必读** |
| [docs/PRODUCT.md](docs/PRODUCT.md) | 产品定位、能力矩阵与路线图——**定功能方向前必读** |
| [docs/RELEASE.md](docs/RELEASE.md) | 发版 SOP + 更新日志写作规范 |
| [CHANGELOG.md](CHANGELOG.md) | 各版本变更记录 |
