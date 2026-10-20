# YoLen 发版 SOP

> 最后更新：2026-10-20
> 本文档是发版的标准操作流程。**照着做，已安装的低版本用户就能检查到更新并下载安装。**
> 第 ① 步要求的更新日志写法见文末「附录 A」。

## 0. 原理（30 秒理解，避免踩坑）

已安装软件的更新链路：

```
检查更新 → 拉 Gitee 仓库 version.json（仓库文件，cache-busting 防 CDN 缓存）
下载更新 → 流式下载 version.json.url 指向的完整安装包（sha512 完整性校验）
安装更新 → 运行 NSIS 安装器 → 安装完成自动运行新版
```

两个**必须满足**的前提，缺一个低版本就检查不到：

| 前提 | 说明 | 违反后果 |
|---|---|---|
| 版本号**递增** | 新版本必须 > 已装版本（semver 比较） | 判定"已是最新"，检查不到 |
| 清单 **push 到 Gitee** | version.json 是 Gitee 仓库里的文件，本地改无效 | 已装软件拉到旧清单，检查不到 |

> 关键认知：**发版 = 改版本 + 构建 + 更新清单 + 上传附件 + push 仓库**，五件事缺一不可。

## 1. 发版流程（5 步）

### ① 改版本号（递增）

- `package.json` → 新版本号（如 1.8.2 → 1.8.3）
- `CHANGELOG.md` → 顶部新增 `[X.Y.Z] - 日期（主题）` 条目（写法见附录 A）

> 版本号 bump 与 `version.json` 是**独立提交**，别混进功能提交里：
> `chore(release): 更新版本号至 X.Y.Z`。功能开发阶段只写 CHANGELOG 条目，不动版本字段。

### ② 一键打包 + 更新清单

```bash
npm run release -- --notes "本次更新说明..."
```

一条命令完成两件事（等价于 `npm run build:win` + `node scripts/release.mjs`）：

- 构建安装包 `dist/YoLen-{version}-setup.exe`
- 更新 `version.json`（版本号 + 说明 + 安装包直链 + sha512）→ 检查/下载更新的依据

> 若已构建过安装包、只想重新生成清单，可单独跑 `node scripts/release.mjs --notes "..."`。

### ③ 上传 Gitee Release 附件

- 新建 Release，tag = `v{version}`
- **必须传**：`YoLen-{version}-setup.exe`（安装包，不传则下载失败）

> ⚠️ **发版前先量体积**：`ls -l dist/*.exe`。Gitee 免费版单附件上限 100MB，
> 安装包已接近上限，超了就传不上去（可压缩空间基本榨干，余量靠升版本时盯住）。

### ④ 提交并推送仓库

```bash
git add package.json CHANGELOG.md version.json
git commit -m "chore(release): v{version}"
git push
```

> **version.json 不 push，已装软件永远检查不到新版本**——这是最常见的坑。

### ⑤ 验证（可选）

- 用一台装了旧版的机器（或降级本地）点"检查更新"→ 应显示"发现新版本 v{version}"
- 点"下载更新"→ 显示下载进度
- 点"安装并重启"→ 运行安装向导 → 安装完成自动运行新版

## 2. 常见坑速查

| 现象 | 原因 | 解法 |
|---|---|---|
| 检查更新"已是最新" | 版本未递增 / version.json 没 push / Gitee CDN 缓存 | 核对版本号 → push → 等几分钟重试 |
| 检查到更新但下载失败 | version.json.url 指向的附件没上传 / url 拼错 | 核对 Gitee Release 附件名与 tag |
| 下载失败：sha512 不匹配 | version.json 的 sha512 与附件不一致（手改清单） | 用 release.mjs 生成，不要手改 |
| 安装时提示文件被占用 | YoLen 进程未退出（NSIS 覆盖文件失败） | 应用启动安装器后会自动退出；手动双击安装包前请先退出 YoLen |
| 打包后 `dist/` 里 electron 版本不对 | `npm install` 被安全守卫打断 → postinstall 跳过 | 补跑 `node node_modules/electron/install.js` |

## 3. 更新机制技术细节（排查用）

- **检查**：`src/main/ipc/handlers/updater.ts` 的 `checkUpdate()`，拉
  `https://gitee.com/YoLen_Ly/yolen/raw/master/version.json`（带 `?t=` + no-cache 头防 CDN 缓存），
  用 semver 与当前版本比对
- **下载**：`downloadUpdate()`，流式下载 `version.json.url` 完整安装包到 `userData/updates/`；
  双超时（总 30 分钟 / 空闲 5 分钟）+ 字节数与 sha512 校验；进度经 `UPDATE_DOWNLOAD_PROGRESS`
  事件推送（≥100ms 节流）
- **安装**：`installUpdate()`，先做 Authenticode 签名校验（未签名 B 档发布放行、签名非法拒绝、
  校验环境异常按完整性放行），再运行 NSIS 安装器并退出本进程
- **清单单一事实源**：version.json（version / notes / url / sha512）
- **发版脚本**：`scripts/release.mjs`（计算安装包 sha512 + 更新 version.json）

---

## 附录 A · 更新日志写作规范

更新日志是**给用户看的版本概览**，不是提交记录、也不是技术文档：

- ✅ 写「加了什么功能、修了什么 bug、体验有哪些提升」
- ❌ 不写实现细节（文件路径、函数名、算法、正则、端口、代码行数、驱动版本范围等）
- ❌ 不堆砌 commit message，多 commit 合并为一条功能描述

> 一句话原则：**读者 30 秒扫完，就知道这个版本值不值得升级。**

### 格式模板

```markdown
## [X.Y.Z] - YYYY-MM-DD（一句话主题）🚀

> 引用块：本版本整体总结（1-2 句，点明核心价值）

### ✨ 新增
- **功能名**：概要描述

### 🐛 修复
- **问题名**：修复效果描述

### 🛠 优化 / 🔒 安全 / 📌 说明 ...
```

### 分节标签（按需选用，不为凑数全放）

| 标签 | 用途 |
|---|---|
| `✨ 新增` | 新功能 / 新模块 / 新能力 |
| `🐛 修复` | bug 修复 |
| `🛠 优化` | 性能、体验、结构改进（无新功能语义） |
| `🔒 安全与健壮性` | 安全加固、防注入、超时兜底、默认值收紧 |
| `🗄️ 主进程` / `🖥️ 渲染层` | 改动按进程分层展示（大版本适用） |
| `📌 说明` | 发版注意、来源声明、行为变更提示 |

规则：每节 2-4 条要点，最多 6 条；小版本通常只需 `✨ 新增` + `🐛 修复`。

### 写作要点

- **标题**：版本号 + 日期 + 括号内一句话主题（2-3 个并列项用「 + 」连接）；
  末尾 emoji 与气质匹配：功能大版本 🚀、外观 🎨、重构 🔧、消息类 📨
- **引用块**：1-2 句总结核心价值，比标题稍展开
- **要点**：每条以 **粗体关键词** 开头（模块名/功能名），冒号后接概要描述；
  只写「做了什么」，不写「怎么做的」；避免空话——`优化了 XX` 应写明效果
  （如：拉取等待 8s → 3s）
- **行为变更**（默认值收紧、接口不兼容）必须用 `🔒` 或 `📌 说明` 显式标注

### 示例对照

| ❌ 过细（不要） | ✅ 概要（要） |
|---|---|
| 新增 `db/connClickhouse.ts`：官方驱动直装 + 建连探活 + 语句分流 | **ClickHouse**：连接 / 树形浏览 / SQL 控制台 / 表数据视图全链路支持 |
| `buildTailSeekOffsets` 按分区末端偏移 seek 回退分配配额 | **Kafka 拉取预览**：读最近 N 条消息，不污染消费位点 |
| `KAFKA_TOPIC_RE` 正则校验长度 ≤ 249、拒绝 `.`/`..` | **Kafka 主题创建**：分区数 / 副本数可配，名称自动校验 |
