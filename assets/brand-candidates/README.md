# 候选品牌图标（未接入）

这里存放**尚未被任何代码引用**的品牌图标，从 `src/renderer/src/assets/` 剥离出来的。
放在 `src/` 外是为了让源码目录只保留真正运行的资源，避免"搜 logo 搜出一堆死文件"。

## 目录

| 目录              | 用途                                                                      | 来源                      |
| ----------------- | ------------------------------------------------------------------------- | ------------------------- |
| `db/`             | 尚未支持的数据库品牌（DB2 / HANA / Cassandra / Trino / ClickHouse 变体…） | DataGrip providers 图标集 |
| `cloud/`          | 云数据仓库与托管库（Redshift / BigQuery / Snowflake / DynamoDB…）         | 同上                      |
| `platform/`       | 生态平台（Apache / IBM / Spark / Liquibase…）                             | 同上                      |
| `db/preview.html` | 图标预览页（浏览器直接打开）                                              | 自建                      |

## 使用方式

接入新数据源时，把需要的 `.svg` 从对应目录**移回** `src/renderer/src/assets/brand/db/`（或
`brand/mq/`），然后在 `components/ui/brand/DbBrandIcon.tsx` 的 `LOGOS` 映射里补一行 import。

## 注意

- 这些文件**不会进构建产物**：Vite 只打包被 import 的资源，`electron-builder` 的 `files`
  白名单只含 `out/**`。
- `preview.html` 里列的是迁移前的全量图标，部分已被移回 `src/`，预览页可能显示不全，属正常。
- TiDB / OceanBase 已正式采用，图标位于 `src/renderer/src/assets/brand/db/`：`tidb.svg` 沿用
  DataGrip 图标集（Apache 2.0），`oceanbase.svg` 取自 OceanBase 官方仓库 `images/logo.svg`
  （裁掉文字部分）。
