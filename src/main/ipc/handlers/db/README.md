# db/ — 数据库模块主进程目录地图

> 11 种类型（mysql / mariadb / doris / postgres / oracle / mssql / clickhouse / sqlite / redis / mongodb / es）的
> 连接、元数据、执行、安全通道全部收敛在本目录。
> **文件多 ≠ 臃肿**：每类型 1 个连接文件 + 每协议族 1 个适配器文件，是「新增类型只登记、不散弹枪改」的代价；
> 单文件最大 198 行，无大杂烩。找代码按「文件名即职责」即可。

## 1. 分层总览（主目录）

| 层 | 文件 | 职责 |
|---|---|---|
| 注册中心 | `index.ts` | 驱动管理 / 连接生命周期 / 凭据加解密安全通道（跨模块共用） |
| 元数据分发 | `meta.ts` | 库/表/schema/字段/注释/DDL 的 IPC 薄分发（无业务逻辑） |
| 执行分发 | `ops.ts` | SQL 查询 / MongoDB·ES 写操作的 IPC 分发 + 入参校验 |
| 连接工厂 | `conn.ts` | kind → 连接实现的分发（协议兼容复用，见 isMysqlFamily） |
| 连接实现 | `connMysql / connPostgres / connMssql / connOracle / connClickhouse / connSqlite / connRedis / connMongo / connEs` | 每类型一个文件：驱动加载、建连、query、驱动级方法（listDatabases/listTables/createDatabase 等） |
| 连接生命周期 | `util.ts` | 连接池 Map / 密码解密 / 断开 / 状态广播（依赖 electron） |
| 纯函数 | `errors.ts` / `serialize.ts` / `sqlClassify.ts` | 错误脱敏与类型提示 / 结果序列化与截断 / 语句分类——**无 electron 依赖，全部可单测** |
| 入参校验 | `validate.ts` | §5.2 五项校验（类型/长度/范围/白名单/结构）纯函数 |

## 2. 元数据适配器层（adapters/）

`meta.ts` 只做「按 kind 取适配器 → 调用」；各协议族的方言/系统表语义在适配器里。

| 文件 | 服务类型 | 说明 |
|---|---|---|
| `base.ts` | 全部 | `DbMetaAdapter` 接口 + `BASE_ADAPTER`（驱动级方法委托 + 非关系型空实现）。**独立存放，避免与 index.ts 循环依赖** |
| `index.ts` | 全部 | kind → 适配器映射（`Record<DbKind, DbMetaAdapter>` 编译期穷尽）+ `adapterFor()` |
| `mysqlFamily.ts` | mysql / mariadb / doris | MySQL 协议族共用（仅系统库过滤与 Doris UNI 主键区分） |
| `postgres.ts` | postgres | 绑定单库校验 + schema 层级 |
| `oracle.ts` | oracle | ALL_* 系统视图 + 手拼 DDL；schema 即用户 |
| `mssql.ts` | mssql | sys 视图三段式限定 + 手拼 DDL |
| `clickhouse.ts` | clickhouse | system 表 + 原生 SHOW CREATE TABLE |
| `sqlite.ts` | sqlite | pragma / sqlite_master |
| `dialect.ts` | — | 方言纯函数：类型串（pg/mssql）、DDL 拼装、字段元数据归一 |

## 3. 一次调用的完整链路

```
渲染层 loadTablesOf(connId, db)
  → window.yolen.listDbTables(id, database)          preload/api.ts
  → IPC DB_LIST_TABLES                                shared/types/ipc.ts
  → meta.ts handler（先过 validate 五项，再取连接）
  → adapterFor(kind).listTables(conn, database)
       mysqlFamily: SHOW TABLES FROM `db`            （SQL 直拼）
       sqlite/oracle/mssql/clickhouse/redis/mongo: BASE 委托 conn.listTables（驱动级）
  → conn.query(...) → 驱动（mysql2/pg/sql.js…，运行时直装）
```

## 4. 新增数据库类型动哪几处（协议兼容可跳过 3/4）

1. `src/shared/types/db.ts`：`DB_KINDS`（品牌/端口）+ `DB_KIND_CAPABILITIES`（能力矩阵，渲染层自动适配）
2. `src/main/drivers/registry.ts`：`DB_DRIVERS`（官方包 + 版本范围，与 package.json devDeps 同步）
3. 新建 `connXxx.ts` + `conn.ts` 补一行分发 —— **协议兼容**（如 MariaDB/Doris 走 MySQL 协议）则把 kind
   加进 `shared/types/db.ts` 的 `MYSQL_FAMILY_KINDS`（conn.ts 的 isMysqlFamily 自动复用 mysql 链路）+ `DB_DRIVERS` 映射到同协议驱动
4. 新建 `adapters/xxx.ts` + `adapters/index.ts` 的 `ADAPTERS` 登记一行 —— **协议兼容**则复用对应族 adapter
5. 渲染层：一般无需改（能力矩阵自动适配）；确认 `components/ui/DbBrandIcon` 与 `utils/connectionString`（连接串识别）有覆盖

## 5. 测试约定

- 测试与源码同目录（`*.test.ts`），vitest 全量跑 `npm test`
- 纯函数（errors / serialize / sqlClassify / validate / dialect）直接单测
- 适配器行为用假连接（mock `query()`）测（`adapters.test.ts`）
- **SQLite 走真实引擎**（`sqliteEngine.test.ts`，devDeps 中的 sql.js）——这是唯一能在无服务器环境做的真实引擎验证
- 其余服务器型数据库（mysql/pg/redis 等）**暂无真实引擎回归**，行为等价性依赖 mock 测试，改动方言逻辑时需谨慎
