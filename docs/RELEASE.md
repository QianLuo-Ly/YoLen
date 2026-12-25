# YoLen 发版 SOP

> 最后更新：2026-12-20
> 本文档是发版的标准操作流程。**照着做，已安装的低版本用户就能检查到更新并下载安装。**
> 第 ① 步要求的更新日志写法见文末「附录 A」。

## 0. 原理（30 秒理解，避免踩坑）

已安装软件的更新链路（**全自动，用户无需点击任何按钮**）：

```
启动 → 自动检查 → 先拉 GitHub raw 的 version.json，失败（超时/不可达）再拉 Gitee raw
                  （每次启动查一次，无更新/失败静默）
发现新版 → 自动下载 version.json.githubUrl（GitHub Release，主通道），失败再试 url（Gitee，备用）
           完整安装包（sha512 完整性校验）
下载完成 → 自动静默安装 → 退出本进程 → 安装器装完自动运行新版（即「重启」）
```

静默安装参数由 `src/main/ipc/handlers/updaterInstallArgs.ts` 构造：
`/S --force-run --updated /D=<当前安装目录>`，四者缺一不可（见第 3 节）。

两个**必须满足**的前提，缺一个低版本就检查不到：

| 前提                            | 说明                                                                                                  | 违反后果                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 版本号**递增**                  | 新版本必须 > 已装版本（semver 比较）                                                                  | 判定"已是最新"，检查不到                   |
| 清单 **push 到 GitHub 与 Gitee** | version.json 两仓必须同步；新客户端优先读 GitHub raw，失败回退 Gitee raw；旧客户端只读 Gitee          | 对应通道拉不到新清单，检查不到             |

> 关键认知：**发版 = 改版本 + 构建 + 更新清单 + 上传两处附件 + push 两个仓库**，六件事缺一不可。

## 1. 发版流程（5 步）

### ① 改版本号（递增）

- `package.json` → 新版本号（如 1.8.2 → 1.8.3）
- `CHANGELOG.md` → 顶部新增 `[X.Y.Z] - 日期（主题）` 条目（写法见附录 A）

> 版本号 bump 与 `version.json` 是**独立提交**，别混进功能提交里：
> `chore(release): 更新版本号至 X.Y.Z`。功能开发阶段只写 CHANGELOG 条目，不动版本字段。

> 兼容约束（≤1.10.3 旧客户端）：旧客户端清单只拉 Gitee raw、下载白名单只认 `gitee.com`，
> 所以 version.json 的 `url` 必须继续指向 Gitee 附件，新增的 `githubUrl` 指向 GitHub Releases；
> 两者由 `release.mjs` 一起生成，不要手改。

### ② 一键打包 + 更新清单

```bash
pnpm run release -- --notes "本次更新说明..."
```

一条命令完成两件事（等价于 `pnpm run build:win` + `node scripts/release.mjs`）：

- 构建安装包 `dist/YoLen-{version}-setup.exe`
- 更新 `version.json`（版本号 + 说明 + `githubUrl`（主）+ `url`（备用）+ sha512）→ 检查/下载更新的依据

> 若已构建过安装包、只想重新生成清单，可单独跑 `node scripts/release.mjs --notes "..."`。

### ③ 上传 GitHub（主）与 Gitee（备用）Release 附件

- 两处都新建 Release，tag = `v{version}`（GitHub 为主通道；Gitee 为备用，同时供旧客户端自动更新）
- 两处**必须上传同名附件**：`YoLen-{version}-setup.exe`（不传则对应通道下载失败）

> ⚠️ **发版前先量体积**：`ls -l dist/*.exe`。Gitee 免费版单附件上限 100MB，
> 安装包已接近上限，超了就传不上去（GitHub Releases 无此限制，但 Gitee 备用仍需上传）。

### ④ 提交并推送两个仓库

```bash
git add package.json CHANGELOG.md version.json
git commit -m "chore(release): v{version}"
git push && git push gitee
```

> **version.json 不 push 任一仓，都会让对应客户端/回退链路检查不到新版本**——这是最常见的坑。
> `git push` 推 GitHub（`origin` 主仓），`git push gitee` 推 Gitee（已配置为 `main → master`）。

### ⑤ 验证（可选）

- 启动装了旧版的软件 → 应自动检查；有新版时提示「正在自动下载并安装…」，无新版不提示
- 下载完成后自动静默安装（**不弹任何向导、不让选目录**）→ 自动退出并重启为新版
- 整机安装（perMachine）会触发一次 UAC 提权确认，这是 Windows 安全边界，代码绕不过（见第 3 节）
- 失败时「设置 → 关于」页显示原因，可「重试安装 / 重试下载」；手动「立即更新」可再触发一次

## 2. 常见坑速查

| 现象                                | 原因                                                                          | 解法                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 检查更新"已是最新"                  | 版本未递增 / version.json 没 push 任一仓 / raw CDN 缓存                       | 核对版本号 → 两仓都 push → 等几分钟重试                         |
| 检查到更新但下载失败                | `githubUrl` 或 `url` 指向的附件没上传 / 地址拼错                              | 核对 GitHub 与 Gitee Release 附件名与 tag（两处都要传、同名）   |
| 下载失败：sha512 不匹配             | version.json 的 sha512 与附件不一致（手改清单）                               | 用 release.mjs 生成，不要手改                                   |
| 安装时提示文件被占用                | YoLen 进程未退出（NSIS 覆盖文件失败）                                         | 应用启动安装器 800ms 后自动退出；手动双击安装包前请先退出 YoLen |
| 装完应用没自动启动                  | 少了 `--force-run`（静默安装默认不启动应用）                                  | 核对 `updaterInstallArgs.ts` 参数与 `nsis.runAfterFinish: true` |
| 静默安装仍弹目录选择                | 少了 `/S`，或 `/D=` 没放在最后                                                | `/D=` 必须是最后一个参数且路径不加引号                          |
| 更新装到了带引号的错误目录          | `spawn` 少了 `windowsVerbatimArguments: true`，Node 给含空格的 `/D=` 加了引号 | 用 `SILENT_INSTALL_SPAWN_OPTIONS`，见第 3 节                    |
| 打包后 `dist/` 里 electron 版本不对 | `pnpm install` 未完成 / postinstall 跳过（未下载 Electron dist）            | 补跑 `node scripts/electron-install.mjs`（读 `.npmrc` 镜像并下载） |

## 3. 更新机制技术细节（排查用）

- **检查**：`src/main/ipc/handlers/updater.ts` 的 `checkUpdate()`，按
  `updaterChannels.ts` 的 `UPDATE_MANIFEST_SOURCES` 顺序拉清单：
  GitHub raw（`main` 分支）→ 失败/超时（每来源 10 秒）切 Gitee raw（`master` 分支），
  带 `?t=` + no-cache 头防缓存；用 semver 与当前版本比对；渲染层 `App.tsx` 每次启动调一次，
  无更新 / 两源都失败静默
- **下载**：`downloadUpdate()`，流式下载完整安装包到 `userData/updates/`；候选地址按
  `version.json.githubUrl`（GitHub，主）→ `url`（Gitee，备用）逐个尝试，全部失败汇总原因；
  全部地址须 HTTPS + 受信域名（`github.com` / `githubusercontent.com` / `gitee.com`）；
  每候选三超时（响应头 20 秒 / 总 30 分钟 / 空闲 5 分钟）+ 字节数与 sha512 校验；
  进度经 `UPDATE_DOWNLOAD_PROGRESS` 事件推送（≥100ms 节流）。
  实现见 `updaterDownload.ts`：先发 `Range: bytes=0-0` 探测——GitHub 支持 Range 则 2MB
  分块 8 并发下载（每块独立重试 2 次，失败即中止其余并在途清理）；Gitee 忽略 Range 返回 200
  则降级单流整包。主通道（后面还有备用候选时）带慢速探测：从首字节起满 12 秒平均速度低于
  300 KB/s 即放弃该通道回退下一候选（最后一个候选不启用，避免全部被放弃）。
- **安装**：下载完成后 `downloadUpdate()` 自动调用 `launchSilentInstall()`（无需用户点击）：
  先做 Authenticode 签名校验（未签名 B 档发布放行、签名非法拒绝、校验环境异常按完整性放行），
  再 `spawn` 安装器并退出本进程。安装包清单是 `requireAdministrator`（整机安装），
  `spawn`（CreateProcess）不弹 UAC 会直接失败，因此权限不足时自动改走
  `Start-Process -Verb RunAs` 提权启动（用户确认一次 UAC），见 `updaterElevate.ts`。
  升级成功或失败都不在磁盘保留安装包：失败当场删，成功由新版首次启动清理（`cleanupUpdateDir()`），
  所以失败重试一律是「重新下载」，渲染层没有单独的「重试安装」入口。
  参数由 `updaterInstallArgs.ts` 构造，四个都不能少：

  | 参数                 | 作用                                   | 漏了会怎样                                        |
  | -------------------- | -------------------------------------- | ------------------------------------------------- |
  | `/S`                 | 静默安装，跳过全部向导页（含目录选择） | 弹向导让用户选目录，违背「不给用户重新选」        |
  | `--force-run`        | 静默安装结束仍拉起新版                 | **装完不启动应用**，用户对着桌面发呆              |
  | `--updated`          | 标记覆盖更新                           | 安装器直接 kill 旧进程，而非留 300ms 让它自行退出 |
  | `/D=<当前 exe 目录>` | 固定安装目录                           | 依赖注册表记录，目录可能漂移                      |

  `/D=` 必须是最后一个参数且路径**不能加引号**（含空格也一样），NSIS 与 electron-builder
  的 `GetDParameter` 都按此约定解析；`nsis.runAfterFinish` 必须保持 `true`，否则 `--force-run` 失效。
  **调用 `spawn` 时必须带 `windowsVerbatimArguments: true`**（已固化在 `updaterInstallArgs.ts`
  的 `SILENT_INSTALL_SPAWN_OPTIONS`）：Node 默认会给含空格参数自动加双引号，把
  `/D=C:\Program Files\YoLen` 变成 `"/D=C:\Program Files\YoLen"`，`GetDParameter` 取
  `/D=` 之后所有字符会得到尾部带引号的错误目录 `C:\Program Files\YoLen"`。
  `perMachine: true` 默认装在 Program Files，路径必然含空格，这个坑必踩。

- **UAC**：`perMachine: true` 的安装包要求管理员权限，从普通权限进程启动时会弹一次系统提权
  确认（Windows 安全边界，应用内绕不过）。用户取消则本次更新中止，可在「关于」页重试。
- **清单单一事实源**：version.json（version / notes / githubUrl / url / sha512）
- **发版脚本**：`scripts/release.mjs`（计算安装包 sha512 + 更新 version.json）

---

## 附录 A · 更新日志写作规范

更新日志是**给用户看的版本概览**，不是提交记录、也不是技术文档。

> 一句话原则：**读者 30 秒扫完，就知道这个版本值不值得升级。**

### 格式模板

```markdown
## [X.Y.Z] - YYYY-MM-DD（一句话主题）🚀

> 引用块：本版本整体总结（1-2 句，点明核心价值）

### ✨ 新增

- **功能名**：概要描述

### 🛠 优化&修复

修复了一些问题和优化使用体验
```

### 分节标签与顺序（按需选用，不为凑数全放）

一个版本内的固定顺序：`✨ 新增` → `📌 说明` → `🛠 优化&修复`（**永远是最后一节**）。

| 标签          | 用途                                                                     |
| ------------- | ------------------------------------------------------------------------ |
| `✨ 新增`     | 新功能 / 新模块 / 新能力                                                 |
| `📌 说明`     | 发版注意、来源声明、行为变更提示                                         |
| `🛠 优化&修复` | 优化与缺陷修复，**正文固定一句「修复了一些问题和优化使用体验」，不逐条展开** |

### 写作要点

- **优化与修复不写细节**：两者合并为一节 `🛠 优化&修复`，正文只有一句
  「修复了一些问题和优化使用体验」。缺陷现象、影响范围、修复手法一律不进更新日志，
  需要留档就写进提交说明或代码注释。
- **位置固定在版本最后**：`🛠 优化&修复` 是该版本最后一节，前面依次是 `✨ 新增`、`📌 说明`。
  历史条目同样按此顺序，不留 `🛠 优化` / `🐛 修复` 这类旧标签。
- **标题**：版本号 + 日期 + 括号内一句话主题（2-3 个并列项用「 + 」连接）；
  末尾 emoji 与气质匹配：功能大版本 🚀、外观 🎨、重构 🔧
- **引用块**：1-2 句总结核心价值，比标题稍展开，同样不列具体缺陷
- **新增**：每条以 **粗体关键词** 开头，冒号后接概要描述；只写「做了什么」，不写「怎么做的」
  ——不写文件路径、函数名、算法、驱动版本范围、代码行数
- **行为变更**（默认值收紧、接口不兼容）必须用 `📌 说明` 显式标注
