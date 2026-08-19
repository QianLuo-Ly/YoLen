# YoLen 发版 SOP（让低版本用户检查到更新）

> 最后更新：2026-08-17
> 本文档是发版的标准操作流程。**照着做，已安装的低版本用户就能检查到更新并增量下载。**

## 0. 原理（30 秒理解，避免踩坑）

已安装软件的更新链路（打包环境）：

```
检查更新 → 拉 Gitee 仓库 version.json（仓库文件，cache-busting 防 CDN 缓存）
下载更新 → 差量优先（electron-updater 读 updates/latest.yml，blockmap 差分）
         → 兜底整包（version.json.url 直链）
```

两个**必须满足**的前提，缺一个低版本就检查不到：

| 前提 | 说明 | 违反后果 |
|---|---|---|
| 版本号**递增** | 新版本必须 > 已装版本（semver 比较） | 判定"已是最新"，检查不到 |
| 清单 **push 到 Gitee** | version.json / latest.yml 是 Gitee 仓库里的文件，本地改无效 | 已装软件拉到旧清单，检查不到 |

> 关键认知：**发版 = 改版本 + 构建 + 更新清单 + 上传附件 + push 仓库**，五件事缺一不可。

## 1. 发版流程（4 步）

### ① 改版本号（递增）

- `package.json` → 新版本号（如 1.4.5 → 1.4.6）
- `CHANGELOG.md` → 顶部新增 `[X.Y.Z] - 日期（主题）` 条目（写作标准见 `docs/CHANGELOG.md`）

### ② 一键打包 + 生成清单

```bash
npm run release -- --notes "本次更新说明..."
```

一条命令完成两件事（等价于 `npm run build:win` + `node scripts/release.mjs`）：
- 构建安装包 `dist/YoLen-{version}-setup.exe` 与 `.blockmap`
- 生成 `updates/latest.yml`（版本号 + 安装包 sha512 + 附件直链）→ 差量下载的依据
- 更新 `version.json`（版本号 + 说明 + 附件直链 + sha512）→ 检查更新的依据

> 若已构建过安装包、只想重新生成清单，可单独跑 `node scripts/release.mjs --notes "..."`。

### ③ 上传 Gitee Release 附件

- 新建 Release，tag = `v{version}`
- **必须传**：`YoLen-{version}-setup.exe`（安装包，不传则下载失败）
- **建议传**：`YoLen-{version}-setup.exe.blockmap`（差分索引，构建时自动生成在 `dist/`）
  - 传了 → 用户**差量下载**（只拉变化字节，90MB 包通常几 MB）
  - 不传 → 用户仍能更新，但回退**整包下载**（功能正常，无增量红利）
  - 一句话：blockmap 是"增量"的锦上添花，不是"能不能更新"的必要条件

### ④ 提交并推送仓库

```bash
git add package.json CHANGELOG.md updates/latest.yml version.json
git commit -m "chore(release): v{version}"
git push
```

> **version.json / latest.yml 不 push，已装软件永远检查不到新版本**——这是最常见的坑。

### ⑤ 验证（可选）

- 用一台装了旧版的机器（或降级本地）点"检查更新"→ 应显示"发现新版本 v{version}"
- 点"下载更新"→ 优先差量（几 MB）；若 Gitee CDN 缓存未刷新会短暂走整包直链，几分钟后再试即差量
- 点"安装并重启"→ 安装器运行 → 自动启动新版

## 2. 常见坑速查

| 现象 | 原因 | 解法 |
|---|---|---|
| 检查更新"已是最新" | 版本未递增 / version.json 没 push / Gitee CDN 缓存 | 核对版本号 → push → 等几分钟重试 |
| 显示"已是最新 v旧版本" | latest.yml 或 version.json 落后于已装版本（发版漏步骤） | 重新走完整流程 |
| 检查到更新但下载失败 | version.json.url 指向的附件没上传 / url 拼错 | 核对 Gitee Release 附件名与 tag |
| 下载走整包不走差量 | latest.yml 未同步（漏跑 release.mjs）/ blockmap 没传 / CDN 缓存 | 跑 release.mjs + 传 blockmap + 等缓存刷新 |
| 下载失败：sha512 不匹配 | version.json 的 sha512 与附件不一致（手改清单） | 用 release.mjs 生成，不要手改 |

## 3. 更新机制技术细节（排查用）

- **检查**：`src/main/ipc/handlers/updater.ts` 的 `checkUpdate()`，主路径拉
  `https://gitee.com/YoLen_Ly/yolen/raw/master/version.json`（带 `?t=` + no-cache 头防 CDN 缓存）；
  version.json 拉取失败时兜底 electron-updater（latest.yml）
- **下载**：`downloadUpdate()`，差量优先（校验 latest.yml 版本 == version.json 版本才用，
  防止清单不同步下载到旧版），不一致/异常回退 version.json.url 直链整包
- **清单单一事实源**：version.json（version / notes / url / sha512）
- **安装**：`installUpdate()` 打开本次会话下载的安装包（B 档无证书，NSIS 手动安装）
- 发版脚本：`scripts/release.mjs`（生成 latest.yml + 更新 version.json）
