# YoLen · 一站式开发者工具箱

把终端、数据库客户端、API 调试工具整合进一个桌面应用，减少开发过程中频繁切换软件。

> **当前状态：UI 框架阶段** —— Monaco/VS Code 风格的暗色三栏布局已就绪，功能模块逐步开发中。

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
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run lint` | ESLint 代码规范检查（flat config） |
| `npm run format` | Prettier 统一代码格式 |
| `npm run build:win` | 打包 Windows 安装包（.exe，含 NSIS 安装版 + 便携版） |
| `npm run build:mac` | 打包 macOS（.dmg，x64 + arm64） |
| `npm run pack` | 仅生成未打包的目录（快速验证） |

## 目录结构

```
src/
├── shared/                    # 主进程与渲染进程共享（纯数据，不依赖 React/Electron）
│   └── types/                 #   ModuleKey / ModuleItem / ModuleDefinition / RuntimeInfo
├── main/                      # Electron 主进程
│   ├── index.ts               #   生命周期入口
│   ├── window.ts              #   窗口工厂（BrowserWindow 配置集中管理）
│   └── ipc/index.ts           #   IPC 处理器注册中心（业务模块 handler 统一挂载）
├── preload/
│   ├── api.ts                 #   暴露给渲染进程的 API 定义（受 shared 类型约束）
│   └── index.ts               #   contextBridge 桥接入口
└── renderer/                  # React 渲染进程
    ├── index.html
    └── src/
        ├── main.tsx           #   挂载入口
        ├── App.tsx            #   应用壳：三栏布局 + 模块/条目选中状态
        ├── app/               #   布局组件：ActivityBar / Sidebar / StatusBar / ModuleContent
        ├── components/        #   通用可复用组件
        │   ├── icons/         #     SVG 图标库（Terminal / Database / Api / Settings…）
        │   └── ui/            #     基础 UI：Card / Badge / EmptyState
        ├── features/          #   业务模块（feature-based）
        │   ├── terminal/      #     终端模块（注册表在此，功能代码后续放子目录）
        │   ├── database/      #     数据库模块
        │   ├── api-client/    #     API 客户端模块
        │   ├── settings/      #     设置模块
        │   ├── types.ts       #     ModuleMeta（共享定义 + UI 扩展）
        │   └── index.ts       #     MODULES 注册表：新增模块在此登记即可接入导航
        └── styles/global.css  #   Monaco 风格暗色主题
```

**新增业务模块三步**：① 在 `features/` 下建目录导出 `ModuleMeta`；② 在 `features/index.ts` 登记；
③ 左侧导航与内容区自动接入，无需改动应用壳代码。

## 模块路线图

- [ ] **终端**：xterm.js + node-pty（Win: conpty / Mac: forkpty）、多会话、主题
- [ ] **数据库**：MySQL / PostgreSQL / Redis 连接、SQL 编辑器、结果表格
- [ ] **API 客户端**：请求编辑、响应预览、历史收藏、环境变量
- [ ] **跨模块联动**（核心亮点）：终端日志一键提取 token → 注入 API 请求 / 查库
- [ ] **设置**：主题、代理、快捷键

## 环境要求

- Node.js ≥ 20.19（开发机当前使用 node 26 LTS 分支）
- npm ≥ 10（npm 26 需先 `npm approve-scripts esbuild electron-winstaller` 放行构建脚本）
- Windows 打包：Windows 10+；macOS 打包需在 Mac 上执行（或 CI）

## 打包产物位置

`dist/` 目录下：`YoLen-<版本>-setup.exe`（NSIS 安装包）、`YoLen-<版本>-portable.exe`（免安装便携版，双击即用）、`YoLen-<版本>.dmg`（macOS）。
