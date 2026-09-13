# YoLen 发版 SOP（让低版本用户检查到更新）

> 最后更新：2026-09-14
> 本文档是发版的标准操作流程。**照着做，已安装的低版本用户就能检查到更新并下载安装。**

## 0. 原理（30 秒理解，避免踩坑）

已安装软件的更新链路（打包环境）：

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

- `package.json` → 新版本号（如 1.7.1 → 1.7.2）
- `CHANGELOG.md` → 顶部新增 `[X.Y.Z] - 日期（主题）` 条目（写作标准见 `docs/CHANGELOG.md`）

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

### ④ 提交并推送仓库

```bash
git add package.json CHANGELOG.md version.json
git commit -m "chore(release): v{version}"
git push
```

> **version.json 不 push，已装软件永远检查不到新版本**——这是最常见的坑。

### ⑤ 验证（可选）

- 用一台装了旧版的机器（或降级本地）点"检查更新"→ 应显示"发现新版本 v{version}"
- 点"下载更新"→ 显示下载进度（约 90 MB）
- 点"安装并重启"→ 运行安装向导 → 安装完成自动运行新版

## 2. 常见坑速查

| 现象 | 原因 | 解法 |
|---|---|---|
| 检查更新"已是最新" | 版本未递增 / version.json 没 push / Gitee CDN 缓存 | 核对版本号 → push → 等几分钟重试 |
| 检查到更新但下载失败 | version.json.url 指向的附件没上传 / url 拼错 | 核对 Gitee Release 附件名与 tag |
| 下载失败：sha512 不匹配 | version.json 的 sha512 与附件不一致（手改清单） | 用 release.mjs 生成，不要手改 |
| 安装时提示文件被占用 | YoLen 进程未退出（NSIS 覆盖文件失败） | 应用启动安装器后会自动退出；若手动双击安装包，请先退出 YoLen |

## 3. 更新机制技术细节（排查用）

- **检查**：`src/main/ipc/handlers/updater.ts` 的 `checkUpdate()`，拉
  `https://gitee.com/YoLen_Ly/yolen/raw/master/version.json`（带 `?t=` + no-cache 头防 CDN 缓存），
  用 semver 与当前版本比对
- **下载**：`downloadUpdate()`，流式下载 `version.json.url` 完整安装包到 `userData/updates/`；
  双超时（总 30 分钟 / 空闲 5 分钟）+ 字节数与 sha512 校验；进度经 `UPDATE_DOWNLOAD_PROGRESS`
  事件推送（≥100ms 节流）
- **安装**：`installUpdate()`，先做 Authenticode 签名校验（未签名 B 档发布放行、签名非法拒绝），
  再运行 NSIS 安装器并退出本进程；安装器装完自动运行新版
- **清单单一事实源**：version.json（version / notes / url / sha512）
- **发版脚本**：`scripts/release.mjs`（计算安装包 sha512 + 更新 version.json）
