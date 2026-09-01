# YoLen 发版 SOP（让低版本用户检查到更新）

> 最后更新：2026-09-01
> 本文档是发版的标准操作流程。**照着做，已安装的低版本用户就能检查到更新并增量下载。**

## 0. 原理（30 秒理解，避免踩坑）

已安装软件的更新链路（打包环境）：

```
检查更新 → 拉 Gitee 仓库 version.json（仓库文件，cache-busting 防 CDN 缓存）
下载更新 → 增量优先（version.json.delta 直链下载内容级增量包，几 MB~十几 MB）
         → 兜底整包（version.json.url 完整安装包直链）
安装更新 → 增量：本地重建新版本文件 → 退出时替换 → 自动重启
         → 整包：运行 NSIS 安装器 → 自动重启
```

**为什么不用 electron-updater 差量**：Gitee 免费版附件 CDN（foruda.gitee.com）不支持
HTTP Range 请求（实测 Range 请求返回 200 全量、无 accept-ranges 头），而 electron-updater
的 blockmap 差量下载依赖多段 Range，必然失败、每次回退全量 90MB。
本项目改为**内容级增量**：发版时对比新旧版本的 `app.asar` 条目与 `app.asar.unpacked` 文件，
生成只含变化文件的增量包；客户端以本地已安装的 `app.asar` 为基线重建新版本（详见
`src/main/updater/delta.ts`），首次更新即可增量。

两个**必须满足**的前提，缺一个低版本就检查不到：

| 前提 | 说明 | 违反后果 |
|---|---|---|
| 版本号**递增** | 新版本必须 > 已装版本（semver 比较） | 判定"已是最新"，检查不到 |
| 清单 **push 到 Gitee** | version.json / updates/manifest-{版本}.json 是 Gitee 仓库里的文件，本地改无效 | 已装软件拉到旧清单，检查不到 |

> 关键认知：**发版 = 改版本 + 构建 + 更新清单 + 上传附件 + push 仓库**，五件事缺一不可。

## 1. 发版流程（5 步）

### ① 改版本号（递增）

- `package.json` → 新版本号（如 1.7.1 → 1.7.2）
- `CHANGELOG.md` → 顶部新增 `[X.Y.Z] - 日期（主题）` 条目（写作标准见 `docs/CHANGELOG.md`）

### ② 一键打包 + 生成清单与增量包

```bash
npm run release -- --notes "本次更新说明..."
```

一条命令完成两件事（等价于 `npm run build:win` + `node scripts/release.mjs`）：
- 构建安装包 `dist/YoLen-{version}-setup.exe` 与 `.blockmap`、`win-unpacked/` 构建产物
- 生成 `updates/latest.yml`（版本号 + 安装包 sha512 + 附件直链，electron-updater 兜底检查用）
- 更新 `version.json`（版本号 + 说明 + 安装包直链 + sha512 + delta 增量包信息）→ 检查/下载更新的依据
- 生成 `updates/manifest-{version}.json`（本次发布全量文件清单，**须提交**，供下次发版算增量包）
- 对比上一版本清单，生成增量包 `dist/YoLen-{version}-delta-from-{prev}.tar.gz`
  （无上一版本 manifest 时跳过，本次升级为全量——首个启用本功能的版本即属此情况）

> 若已构建过安装包、只想重新生成清单，可单独跑 `node scripts/release.mjs --notes "..."`。
> 上一版本发布时漏了 manifest？对上一版本（已构建 dist）补跑一次本脚本即可，后续版本恢复增量。

### ③ 上传 Gitee Release 附件

- 新建 Release，tag = `v{version}`
- **必须传**：`YoLen-{version}-setup.exe`（安装包，不传则下载失败）
- **建议传**：`YoLen-{version}-setup.exe.blockmap`（electron-updater 兜底检查用）
- **生成了就传**：`YoLen-{version}-delta-from-{prev}.tar.gz`（内容级增量包）
  - 传了 → 紧邻上一版本的用户**增量更新**（几 MB~十几 MB），应用后自动重启
  - 不传 → 用户仍能更新，但回退**整包下载**（90MB，功能正常，无增量红利）

### ④ 提交并推送仓库

```bash
git add package.json CHANGELOG.md updates/latest.yml updates/manifest-{version}.json version.json
git commit -m "chore(release): v{version}"
git push
```

> **version.json / manifest 不 push，已装软件永远检查不到新版本**——这是最常见的坑。

### ⑤ 验证（可选）

- 用一台装了旧版的机器（或降级本地）点"检查更新"→ 应显示"发现新版本 v{version}"
- 点"下载更新"→ 优先增量（几 MB，界面标注「增量更新（约 X MB）」）
- 点"更新并重启"→ 应用变更 → 自动重启进入新版（不再弹安装向导）
- 若 Gitee CDN 缓存未刷新会短暂走整包直链，几分钟后再试即增量

## 2. 常见坑速查

| 现象 | 原因 | 解法 |
|---|---|---|
| 检查更新"已是最新" | 版本未递增 / version.json 没 push / Gitee CDN 缓存 | 核对版本号 → push → 等几分钟重试 |
| 显示"已是最新 v旧版本" | latest.yml 或 version.json 落后于已装版本（发版漏步骤） | 重新走完整流程 |
| 检查到更新但下载失败 | version.json.url 指向的附件没上传 / url 拼错 | 核对 Gitee Release 附件名与 tag |
| 下载走整包不走增量 | delta 包没上传 / delta.from ≠ 已装版本（跨版本升级）/ 首次发布无 manifest | 上传增量包 + 核对版本链 + 等 CDN 缓存刷新 |
| 下载失败：sha512 不匹配 | version.json 的 sha512 与附件不一致（手改清单） | 用 release.mjs 生成，不要手改 |
| 增量应用提示"安装目录无写入权限" | 用户装到 Program Files（全机器安装） | 引导用户改用完整安装包更新或管理员运行 |

## 3. 更新机制技术细节（排查用）

- **检查**：`src/main/ipc/handlers/updater.ts` 的 `checkUpdate()`，主路径拉
  `https://gitee.com/YoLen_Ly/yolen/raw/master/version.json`（带 `?t=` + no-cache 头防 CDN 缓存）；
  version.json 拉取失败时兜底 electron-updater（latest.yml，仅检查不下载）
- **下载**：`downloadUpdate()`，`version.json.delta.from === 当前版本` 时走内容级增量
  （流式下载增量包 → sha512 校验 → 解包 → manifest 校验）；否则回退 `version.json.url` 直链整包
- **应用**：`installUpdate()` 增量路径——以本地 `app.asar` 为基线重建新版本
  （`src/main/updater/delta.ts`：解包旧 asar → 覆盖变化条目 → 重新打包 → 逐条校验），
  写权限探测通过后由引导脚本 `apply.ps1` 在退出后原子替换并重启；失败自动回滚
- **清单单一事实源**：version.json（version / notes / url / sha512 / delta）
- **发版脚本**：`scripts/release.mjs`（生成 latest.yml + 全量 manifest + 增量包 + 更新 version.json）
