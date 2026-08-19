# YoLen 更新日志

## [1.5.0] - 2026-08-19（数据库新增 ClickHouse 支持）🚀

> 数据库模块新增第 7 种类型 ClickHouse：官方 `@clickhouse/client` 驱动（HTTP 8123 接口）运行时按需直装，
> 连接 / 树形浏览 / SQL 控制台 / 表数据视图（分页、筛选、排序、行内编辑、DDL、导出）全链路支持

### ✨ 新增
- **ClickHouse 连接**：默认端口 8123（HTTP 接口）、用户名 / 密码认证、默认库绑定；
  连接串导入支持 `jdbc:clickhouse://` / `clickhouse://`
- **树形浏览**：库 / 表列表（`system.databases` / `system.tables`，过滤系统库与 Dictionary 对象）、
  字段元数据（`system.columns`：类型 / 注释 / 主键标记 / 默认表达式）、表注释、SHOW CREATE 完整 DDL
- **SQL 控制台与表数据视图**：SELECT 类语句走 JSON 结果集（列名取自 meta），DDL/INSERT 走 command
  （rowCount = written_rows）；标识符反引号引用、字符串按 MySQL 同规则转义、LIMIT/OFFSET 分页
- **视图识别**：右键清空 / 删除时按 engine 判定 View / MaterializedView（走 DROP VIEW，拒绝 TRUNCATE）；
  默认表达式列（DEFAULT/MATERIALIZED/ALIAS）视为服务器生成列，新增行无需填写

### 🗄️ 主进程
- 新增 `db/connClickhouse.ts`：官方驱动直装 + 建连探活 + 语句分流（query/command）+ 服务端
  `query_params` 命名参数绑定（位置参数数组映射为 `{p0:String}` 占位符）
- `drivers/registry.ts` 与 `package.json` 同步登记 `@clickhouse/client`（^1.10.0，单一事实源）
- 幂等重连比较纳入默认库变更（换库后自动重建连接，与 PostgreSQL 行为一致）

### 🖥️ 渲染层
- 类型元数据（DB_KINDS：默认端口 / 用户名占位）、默认端口表、品牌图标
  （DataGrip 图标集 `clickHouse.svg`）、类型徽章品牌黄配色
- SQL 控制台开放 ClickHouse、表数据视图接入 ClickHouse、树解析按纯表名处理
- **侧栏状态点改为「连接池多在线」**：多连接可同时点亮（此前为「当前连接」单点语义，
  连第二个连接会把第一个熄灭）；状态点由主进程连接池推送实时同步
  （连接建立 / 断开 / 服务端掉线均即时反映，杜绝假活）；树形浏览的「在线」判断同步
  改为按实际连接池判定（此前连 A 后 B 的树会误判为未连接）

## [1.4.5] - 2026-08-18（数据库 / 消息队列品牌图标切换为 DataGrip 图标集）🎨

> 品牌图标全面切换为 DataGrip（IntelliJ Platform）providers 图标集：数据库 6 类 + 消息队列 3 类
> 风格统一并适配深浅主题；新增 100+ 数据库 / 云服务 / 平台品牌图标素材库按模块分类归档；
> RocketMQ 官方图标集无对应图标，保留原官方 logo

### 🎨 品牌图标
- **数据库 6 类**（MySQL / PostgreSQL / SQL Server / Redis / MongoDB / Elasticsearch）切换为 DataGrip providers 图标集
- **消息队列 3 类**（RabbitMQ / Kafka / ActiveMQ）同源切换，与数据库图标风格统一
- **深色主题适配**：mysql / postgresql / redis / kafka 有官方 **_dark** 变体自动切换，其余固定品牌色两种主题通用
- **RocketMQ 保留原官方图标**（providers 图标集无此品牌）

### 🗂️ 资产整理
- 图标按模块分类归档：**db-logos**（数据库引擎 70 个）/ **mq-logos**（消息队列 5 个）/ **cloud-logos**（云服务与数据平台 18 个）/ **platform-logos**（厂商与工具品牌 15 个）
- 移除旧 simple-icons / devicon 图标与 ActiveMQ 方形 PNG（圆形裁切逻辑一并移除）
- 新增 **db-logos/preview.html** 图标预览页（关键字筛选 + 深浅主题分栏）

### 📌 说明
- 图标来源：DataGrip 2026.2.3 的 lib/intellij.platform.ide.jar → providers/*.svg（IntelliJ Platform，Apache-2.0 开源，各文件头版权声明原样保留）

## [1.4.4] - 2026-08-17（代码架构重构：超大文件职责拆分）🔧

> 纯结构重构、无功能变更：将代码库中最大的几个文件按职责拆分（ActiveMQ / RabbitMQ 模块
> 与渲染层大组件），行为与外部接口完全不变，typecheck / lint / build 门禁全绿

### 🗄️ 主进程 · 消息队列模块拆分
- **ActiveMQ（1207 行 → 404 行）**拆为三个文件：
  - `mq/jolokia.ts`：Jolokia HTTP 客户端与队列/主题探测（search / read / exec / 错误清洗）
  - `mq/admin.ts`：管理 API 操作（创建 / 删除 / 清空队列 / 删除单条消息）
  - `mq/activemq.ts`：STOMP 连接与 MqDriver 实现（tail / publish / 列表降级）
- **RabbitMQ（549 行 → 267 行）**拆为两个文件：
  - `mq/rabbitAdmin.ts`：Management API 客户端（列表 / 绑定 / 队列交换机生命周期）+ 名称校验
  - `mq/rabbit.ts`：amqp 通道操作（连接重连 / tail / purge / 删除单条 / publish）
- 移除 activemq 未使用的 http / https 模块导入

### 🖥️ 渲染层组件拆分
- **RedisKeyView（611 行 → 240 行）**：状态与命令操作抽 `useRedisKey` hook，
  纯函数 `redisValueCommand` / `pairZsetRows` 下沉 `redis.ts`
- **TableDataView**：`buildSelectSql` 与分页常量下沉 `sql.ts`
  （与其余 SQL 生成器同处一地，分页大小单一事实源）
- **MqPanel**：消息体渲染拆 `MqMessageBody` / `mqFormat`
- **App.tsx**：多表标签管理（事件订阅 + 打开 / 关闭逻辑）抽 `useTableTabs` hook

### 📌 说明
- 纯结构重构，无功能与行为变化；拆分后最大单文件由 1207 行降至 562 行

## [1.4.3] - 2026-08-15（应用内置增量更新：差量下载 + 一键安装自动重启）🚀

> 引入 electron-updater 差分更新：检查更新只下载变化字节（安装包 90MB 级时通常仅数 MB），
> 内置下载进度展示，下载完成后一键安装并自动重启到新版，不再跳转浏览器

### ✨ 新增
- **内置增量更新**：electron-updater 差量下载，仅拉取变化字节，大幅减少更新流量
- **下载进度展示**：关于页下载按钮 → 实时进度条（百分比 / 已下载 / 总量）
- **一键安装自动重启**：下载完成点击「安装并重启」→ 应用自动退出 → 安装器装完自动运行新版
- **发版脚本** `scripts/release.mjs`：自动计算 sha512 生成 `updates/latest.yml`（Gitee Release 绝对直链），交叉验证与 electron-builder 产物一致

### 🛠 优化
- 检查更新接入 electron-updater：打包环境读 latest.yml 差量检查；dev 环境回退 version.json 轻量检查
- 下载完成不再提示安装包保存位置

### 📦 发版注意
- Gitee Release 附件需同时上传安装包与 `.blockmap`（差量索引，增量更新必需）

## [1.4.2] - 2026-08-14（ActiveMQ 收发链路修复：消息丢失 / 类型误判 / 拉取提速 / 删除单条）🚀

> ActiveMQ 收发链路全面修复：消息被静默丢弃、ANYCAST 队列误判为主题、拉取干等 8s、purge 失效等问题，
> 并补齐删除单条消息与队列消息数显示，加固 STOMP 帧注入防护

### ✨ 新增
- **删除单条消息（ActiveMQ）**：Jolokia `browse` + `removeMessage` 内容匹配删除（Artemis），
  ActiveMQ 面板每条消息的删除按钮可用（此前报「仅 RabbitMQ 支持」）
- **列表显示消息数**：队列列表并行读取队列级 `MessageCount`，chip 显示准确消息数
- **过滤临时队列**：列表过滤 Artemis 临时 topic 订阅队列（UUID 名），不再出现垃圾项

### 🐛 修复
- **发送/拉取消息被静默丢弃**：Artemis 2.44 的 STOMP 裸名 SEND/SUBSCRIBE 不会自动创建队列，
  且默认走 MULTICAST 广播语义——队列不存在时消息直接丢失、拉取永远为空；
  发送/拉取前自动探测并创建 ANYCAST 队列（需配置管理端口）
- **ANYCAST 队列被误判为主题**：Jolokia 列表类型判定改用 `search` 枚举队列 MBean
  （MBean 名自带 `routing-type`）；原按 addresses 汇总 `RoutingTypes` 索引匹配在 BOTH 地址下
  会把队列误判为 MULTICAST 主题，触发「主题消息广播后即被消费」的错误提示且拉不到消息
- **清空队列（purge）在 Artemis 失效**：队列 MBean search pattern 的 `broker="*"` 组合不命中，
  改用 domain 通配 `*`（实测 2.44 有效）
- **拉取等待过久**：订阅式拉取收到消息后增加 600ms 静默窗口（攒不满 count 不再干等），
  总超时 8s → 3s；有消息时约 0.7s 返回，空队列最多 3s（ActiveMQ / Kafka 均生效）

### 🔒 安全与健壮性
- **STOMP 帧注入防护**：目的地（队列/主题名）与自定义 header 值含 `\r\n\0` 会破坏帧结构
  （可伪造 header/命令），统一校验拒绝
- **临时连接断开超时兜底**：`disconnect` 等待 RECEIPT 无超时会挂起泄漏连接，
  增加 3s 超时强制销毁底层 TCP（broker 检测到断开仍会 requeue 未确认消息）

## [1.4.1] - 2026-08-13（ActiveMQ 功能复盘补齐）📨

> ActiveMQ 模块全面复盘：对照 RabbitMQ 补齐队列管理能力、修复连接健壮性与协议兼容问题

### ✨ 新增
- **删除队列**：管理 API（Jolokia exec）删除队列（Artemis `destroyQueue` / Classic `removeQueue`），
  队列列表 chip 展示删除按钮（RabbitMQ / ActiveMQ 均支持）
- **清空队列**：管理 API 清空队列消息（Artemis `removeAllMessages` / Classic `purgeQueue`），
  ActiveMQ 面板「清空队列」按钮可用（此前点击报「仅 RabbitMQ 支持」）
- **创建主题**：创建弹窗支持选择类型（队列 ANYCAST / 主题 MULTICAST），
  Artemis 走 `createQueue` + routingType，Classic 走 `addTopic`
- **Classic 兼容**：STOMP 主题前缀按 broker 类型自动选择（Artemis `jms.topic.` / Classic `/topic/`），
  列表探测成功后自动识别；此前 Classic 上主题收发会失败

### 🐛 修复
- **连接健壮性**：stompit 连接（主连接 + 临时连接）补挂 `error` 监听，
  此前 broker 断开/心跳超时会 emit('error') 无人处理（靠全局 uncaughtException 兜底，日志噪音）；
  主连接断开现在会通知渲染层刷新「已连接」状态，杜绝连接池假活
- **超时选项修正**：stompit 有效连接超时选项是 `timeout`，原 `connectTimeout` 被静默忽略
- **UI 能力位**：ActiveMQ 面板隐藏「删除单条消息」按钮（内容匹配删除仅 RabbitMQ 支持），
  「清空队列」按能力显示（此前点了报错）
- **发送头防护**：过滤 STOMP 保留字 `destination` / `content-length`，
  防止自定义头覆盖目标或破坏帧结构
- **消息时间**：解析 Artemis STOMP `timestamp` 头，消息列表展示时间

## [1.4.0] - 2026-08-12（架构重构 + 工程规范化 + 模块懒加载）🚀

> 数据库/MQ 大组件拆分、主进程 handler 按职责分文件、PostgreSQL 并发查询修复；渲染层六大模块重组件全部改为按需加载

### ⚡ 轻量启动（低内存占用亮点）
- 模块级懒加载：terminal / database / api-client / mq / k8s / settings 六模块的重组件
  （会话视图、收发面板、请求编辑器、设置页、各弹窗）全部改 `React.lazy` 按需加载，
  启动仅解析应用壳 + 当前模块代码
- 主 bundle（index-*.js）实测 **493KB → 153KB（减 69%）**；xterm（404KB）移出启动
  预加载，仅进入 SSH 会话时下载；启动 JS 解析量约 1.44MB → 695KB（减 52%）
- 共享 Suspense 组件 `components/ui/ViewSuspense.tsx` 统一内容区加载占位；
  弹窗/侧栏场景用 `fallback={null}` 静默等待，无空白闪烁
- ESLint 对模块注册文件豁免 `react-refresh/only-export-components`
  （注册文件混合导出 meta 与懒加载组件，fast refresh 无意义）

### 🗄️ 数据库模块重构
- 大组件拆分：TableDataView 拆出行编辑（`useRowEditing`）/ 两段式筛选（`useTableFilter`）/
  列管理（`useTableColumns`）三个 hooks，ResultTable 列宽/列序逻辑下沉 `components/`
- 主进程 handler 按职责拆分：`db/index.ts`（698 行）→ `meta.ts`（元数据：库/表/schema/字段/注释/DDL/建库）
  + `ops.ts`（SQL 查询 / Mongo / ES 写）+ `index.ts`（连接生命周期 / 驱动 / 加解密）
- 组件化清理：移除冗余 UI 组件，旧版快照归档 `backup/`
- 🐛 **PostgreSQL 并发查询修复**：pg Client 单连接并发 `query` 会触发弃用警告（pg@9 起抛错），
  同一连接上的查询改串行队列执行
- 列顺序记忆：列宽 / 列序按表维度持久化（`db.colorder.*`），拖拽重排后重开保持

### 📨 MQ 面板拆分
- MqPanel（818 行）拆为 `MqBindingsPanel`（交换机绑定展示 / 绑定 / 解除）
  + `MqCreateDestModals`（队列 / 交换机创建弹窗）

### 🔧 工程规范化
- 品牌图标 DbBrandIcon / MqBrandIcon 下沉 `components/ui/`（消除跨模块组件引用）
- 共享类型导入路径统一 + IPC 可信来源校验优化
- 驱动状态存储 / 共享工具 / 连接存储收尾
- `.gitattributes` 统一 LF 换行符、`.npmrc` 进入忽略列表
- AGENTS.md 补充驱动版本策略（`registry.ts` 与 `package.json` 同步维护、只升不降、只用官方包）

## [1.3.0] - 2026-08-08（K8s + 驱动统一）🚀

> 六大模块全部可用；所有运行时驱动统一走官方 npm 直装

### ☸️ Kubernetes 模块
- kubeconfig 读取本机默认配置，上下文切换 + 集群信息展示
- Namespace 选择 + Pod / Deployment / Service 资源浏览（状态/就绪/副本/端口）
- Pod 日志查看（弹窗）、删除 Pod（滚动重启，含应用内确认框）
- 驱动按需下载（官方 npm 直装，不随安装包分发）

### 🔄 驱动架构统一
- DB / MQ / K8s 驱动统一走 `src/main/drivers/`：官方 npm registry 直装 + sha512 完整性校验
- 支持 `YOLEN_NPM_REGISTRY` 指向内网镜像

## [1.2.0] - 2026-08-07（消息队列）📨

> 新增 MQ 模块：RabbitMQ / Kafka / ActiveMQ

### 📨 消息队列模块
- RabbitMQ：交换机 / 队列 / 绑定管理、发布 / 消费预览（预览不消费，可确认/拒绝）、队列 purge、单条消息删除
- Kafka：主题列表、生产 / 消费预览
- ActiveMQ：队列 / 主题、生产 / 消费
- 管理操作（建交换机/队列/绑定、删除、purge）仅 RabbitMQ 支持
- 驱动运行时按需直装（官方 npm，sha512 校验）

## [1.1.0] - 2026-08-05（终端 + 数据库扩展 + API 增强）🚀

> 终端上线，数据库扩至 6 类型，API 客户端补齐长连接 / GraphQL / 压测 / 代码生成

### 🖥️ 终端模块
- SSH 远程终端（xterm.js + ssh2 交互会话，支持保存连接配置）
- SFTP 文件管理（浏览 / 上传 / 下载）
- 🎯 跨模块联动闭环：终端日志解析 → 提取 traceID/请求参数 → 一键带参复现 API 请求

### 🗄️ 数据库扩展
- 扩展至 6 类型：新增 SQL Server / Redis / MongoDB / Elasticsearch
- Redis 键值视图、Mongo / Elasticsearch 集合文档浏览
- 建库、DDL 查看、字段悬停提示

### 🌐 API 客户端增强
- 新增 SSE / Socket.IO / GraphQL
- 压测、代码生成、历史记录、集合管理
- curl 导入 / 复制为 curl

## [1.0.0] - 2026-08-04（第一天）🚀

> 首个可用版本：一站式开发者工具箱（终端 / 数据库 / API 客户端）

### 🏗️ 应用底座
- 三栏布局 + 状态栏，深空霓虹品牌视觉，冰蓝主色
- 🌗 主题系统：浅色 / 深色 / 跟随系统，10 色强调色 + 自定义取色器
- ⚙️ 设置中心：外观 / 代理 / 字体 / 关于
- 📦 打包支持：Windows .exe / macOS .dmg

### 🗄️ 数据库模块
- 🔌 MySQL / PostgreSQL 连接，驱动按需下载
- 🌳 树形浏览：多选库、缓存复用、右键编辑/删除连接
- 📊 表数据：双击加载、分页、排序、行内编辑、主键安全删除
- 📋 表结构视图、字段悬停提示、DDL 查看
- 📤 导出 CSV / SQL / JSON
- 🔗 表数据一键转 API 请求

### 🌐 API 客户端模块
- 🚀 HTTP 请求（参数 / 请求头 / 多种请求体）
- 🔌 WebSocket 客户端
- 📥 curl 导入

### 📌 说明
- 版本号 1.0.0：首个可交互里程碑，终端模块规划中
- 数据库驱动按需下载，首次使用需在新建连接中下载
