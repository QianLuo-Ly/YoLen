import type { TlsConfigFields } from './tls';

/** 数据库类型 */
export type DbKind =
  | 'mysql'
  | 'mariadb'
  | 'doris'
  | 'tidb'
  | 'oceanbase'
  | 'postgres'
  | 'oracle'
  | 'dm'
  | 'redis'
  | 'mongodb'
  | 'es'
  | 'mssql'
  | 'clickhouse'
  | 'influxdb'
  | 'sqlite';

/**
 * 支持中断正在执行查询的数据库类型（渲染层据此决定是否展示「取消」按钮）。
 *
 * 未列入的不是遗漏，而是硬限制：
 * - `redis`：ioredis 无单命令撤销能力，只能断开整条连接（会连带丢掉排队中的命令），
 *   收益与副作用不成比例。
 * - `dm`（达梦）：dmdb 官方驱动未暴露任何中断入口（无 cancel / abort / break，
 *   也没有可供另开连接击杀的会话标识），只能断连，故界面不提供取消按钮。
 *   注意与 Oracle 的区别：Oracle 的 oracledb 有原生 break，达梦没有。
 *
 * 其余类型的实现方式：PG / MySQL 协议族另开一条临时连接下发取消命令
 * （pg_cancel_backend / KILL QUERY）；SQL Server / Oracle / ClickHouse / Elasticsearch / MongoDB
 * 均使用驱动原生取消能力；InfluxDB 使用驱动 useCancellable 停止消费响应流
 * （不销毁 TCP，服务端查询自然结束，但客户端立即返回「已取消」）。
 *
 * `sqlite` 是**唯一带副作用的**：sql.js 为同步 WASM，没有语句级中断手段，
 * 中断只能终止承载它的 worker 线程 —— 查询确实立刻停下，但该连接随之失效、需要重新连接。
 * 因为每次写操作都已即时落盘，终止不丢已提交数据；且同一场景下不中断也会在超时后
 * 走同一条路径，主动取消只是把等待从 30s 缩短为即时。
 */
export const CANCELABLE_DB_KINDS = new Set<DbKind>([
  'mysql',
  'mariadb',
  'doris',
  // TiDB / OceanBase 走 MySQL 协议链路，同样支持 KILL QUERY 语句级中断
  'tidb',
  'oceanbase',
  'postgres',
  'oracle',
  'mongodb',
  'es',
  'mssql',
  'clickhouse',
  'influxdb',
  // SQLite：终止执行查询的 worker 线程（连接随之失效，需重连；见上文说明）
  'sqlite'
]);

/** 数据库类型元数据（连接表单 / 驱动下载 / 默认端口，主进程与渲染层共用） */
export interface DbKindMeta {
  kind: DbKind;
  /** 显示名（连接卡片 / 默认连接名） */
  label: string;
  /** 默认端口 */
  defaultPort: number;
  /** 是否需要下载驱动（全部类型都需要；驱动按需下载统一管理） */
  needsDriver: boolean;
  /** 是否需要用户名（Redis 常无，Mongo/ES 可空） */
  needsUser: boolean;
  /** 是否需要密码 */
  needsPassword: boolean;
  /** 用户名输入占位符 */
  userPlaceholder: string;
  /** 用户名输入标签（缺省「用户名」；InfluxDB 该字段承载 org，标签需直说） */
  userLabel?: string;
  /** 密码输入标签（缺省「密码」；InfluxDB 该字段承载 API Token） */
  passwordLabel?: string;
  /** 密码输入占位符（缺省圆点） */
  passwordPlaceholder?: string;
  /** 默认连接名 */
  namePlaceholder: string;
  /** 连接卡片描述 */
  description: string;
  /** 是否为文件型数据库（SQLite：用文件路径而非 host/port 连接，表单切换为路径输入） */
  fileBased?: boolean;
}

/** 全部支持类型（MySQL → PG → SQL Server → ClickHouse → Redis → MongoDB → ES） */
export const DB_KINDS: DbKindMeta[] = [
  {
    kind: 'mysql',
    label: 'MySQL',
    defaultPort: 3306,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'root',
    namePlaceholder: 'MySQL 连接',
    description: '端口 3306'
  },
  {
    kind: 'mariadb',
    // MariaDB 与 MySQL 协议兼容，后端复用 mysql2 驱动与全部 mysql 链路，仅 UI 品牌区分
    label: 'MariaDB',
    defaultPort: 3306,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'root',
    namePlaceholder: 'MariaDB 连接',
    description: '端口 3306'
  },
  {
    kind: 'doris',
    // Apache Doris 走 MySQL 协议（FE query 端口 9030），后端复用 mysql2 驱动与 mysql 链路，仅 UI 品牌区分
    label: 'Doris',
    defaultPort: 9030,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'root',
    namePlaceholder: 'Doris 连接',
    description: '端口 9030'
  },
  {
    kind: 'tidb',
    // TiDB 兼容 MySQL 协议（默认 4000 端口），后端复用 mysql2 驱动与 mysql 链路，仅 UI 品牌区分
    label: 'TiDB',
    defaultPort: 4000,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'root',
    namePlaceholder: 'TiDB 连接',
    description: '端口 4000'
  },
  {
    kind: 'oceanbase',
    // OceanBase MySQL 模式（默认 2881 端口）；Oracle 模式协议不兼容，不在支持范围。
    // 默认租户用 root 即可（实测 root / root@sys 等价）；多租户集群连业务租户才需 @tenant 后缀
    label: 'OceanBase',
    defaultPort: 2881,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'root',
    namePlaceholder: 'OceanBase 连接',
    description: '端口 2881'
  },
  {
    kind: 'postgres',
    label: 'PostgreSQL',
    defaultPort: 5432,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'postgres',
    namePlaceholder: 'PostgreSQL 连接',
    description: '端口 5432'
  },
  {
    kind: 'oracle',
    label: 'Oracle',
    // oracledb@6 thin 纯 JS 模式；连接串为 host:port/service_name
    defaultPort: 1521,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'system',
    namePlaceholder: 'Oracle 连接',
    description: '端口 1521'
  },
  {
    kind: 'dm',
    // 达梦 DM8：官方纯 JS 驱动 dmdb（无原生绑定）；单实例多模式，UI 的「库」层承载模式（schema），
    // 与 Oracle「schema 即库层节点」语义一致。库字段因此是模式名（登录模式，连接后可切换）
    label: '达梦',
    defaultPort: 5236,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'SYSDBA',
    namePlaceholder: '达梦连接',
    description: '端口 5236'
  },
  {
    kind: 'mssql',
    label: 'SQL Server',
    defaultPort: 1433,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'sa',
    namePlaceholder: 'SQL Server 连接',
    description: '端口 1433'
  },
  {
    kind: 'clickhouse',
    label: 'ClickHouse',
    // 官方 JS 客户端走 HTTP 接口（默认端口 8123；原生 TCP 9000 不在驱动支持范围）
    defaultPort: 8123,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'default',
    namePlaceholder: 'ClickHouse 连接',
    description: '端口 8123'
  },
  {
    kind: 'influxdb',
    label: 'InfluxDB',
    // 官方 JS 客户端走 HTTP 接口（默认端口 8086），查询语言为 Flux（仅支持 InfluxDB 2.x）；
    // 「用户名」字段承载 org（组织名，查询 API 必需），密码字段承载 API Token
    defaultPort: 8086,
    needsDriver: true,
    needsUser: true,
    needsPassword: true,
    userPlaceholder: 'org（组织名）',
    userLabel: '组织（org）',
    passwordLabel: 'API Token',
    passwordPlaceholder: 'InfluxDB API Token',
    namePlaceholder: 'InfluxDB 连接',
    description: '端口 8086'
  },
  {
    kind: 'redis',
    label: 'Redis',
    defaultPort: 6379,
    needsDriver: true,
    // 用户名可选：Redis 6+ 开启 ACL 时可指定非 default 用户；本地无认证留空
    needsUser: true,
    needsPassword: true,
    userPlaceholder: '（可选）',
    namePlaceholder: 'Redis 连接',
    description: '端口 6379'
  },
  {
    kind: 'mongodb',
    label: 'MongoDB',
    defaultPort: 27017,
    needsDriver: true,
    // 用户名可选：本地无认证直连；服务器开启认证时填写（主进程据此拼接认证 URI）
    needsUser: true,
    // 密码可选：本地 MongoDB 默认无认证，留空直连
    needsPassword: false,
    userPlaceholder: '（可选）',
    namePlaceholder: 'MongoDB 连接',
    description: '端口 27017'
  },
  {
    kind: 'es',
    label: 'Elasticsearch',
    defaultPort: 9200,
    needsDriver: true,
    needsUser: false,
    needsPassword: true,
    userPlaceholder: '（可选）',
    namePlaceholder: 'Elasticsearch 连接',
    description: '端口 9200'
  },
  {
    kind: 'sqlite',
    // 文件型数据库：无 host/port，连接配置用 filePath；关系型视图（SQL 控制台 / 表数据）全复用
    label: 'SQLite',
    defaultPort: 0,
    needsDriver: true,
    needsUser: false,
    needsPassword: false,
    userPlaceholder: '（不需要）',
    namePlaceholder: 'SQLite 连接',
    description: '文件型数据库',
    fileBased: true
  }
];

/** 按类型取元数据（未匹配回退第一个） */
export function dbKindMeta(kind: DbKind): DbKindMeta {
  return DB_KINDS.find((k) => k.kind === kind) ?? DB_KINDS[0];
}

/**
 * MySQL 协议族（协议兼容，后端共用 mysql2 驱动与 mysql 链路，仅 UI 品牌区分）：
 * MariaDB 协议与 MySQL 兼容、Doris 走 MySQL 协议（FE query 端口 9030）、
 * TiDB 兼容 MySQL 协议（4000）、OceanBase MySQL 模式（2881）。
 * 建连 / 元数据查询 / SQL 方言等「协议族共分支」判断的单一事实源，
 * 新增协议兼容类型时只需维护此集合，避免各处 kind 列表漂移。
 * 声明为类型守卫：分支内将 kind 收窄为协议族成员，配合 assertNever 实现编译期穷尽性检查。
 */
export const MYSQL_FAMILY_KINDS = new Set<DbKind>([
  'mysql',
  'mariadb',
  'doris',
  'tidb',
  'oceanbase'
]);

/** 是否为 MySQL 协议族（类型守卫，见 MYSQL_FAMILY_KINDS） */
export function isMysqlFamily(
  kind: DbKind
): kind is 'mysql' | 'mariadb' | 'doris' | 'tidb' | 'oceanbase' {
  return MYSQL_FAMILY_KINDS.has(kind);
}

/** PostgreSQL 系统 schema（主进程过滤 / 渲染层置底展示共用，单一来源） */
export const PG_SYSTEM_SCHEMAS = [
  'pg_catalog',
  'information_schema',
  'pg_toast',
  'pg_temp_1',
  'pg_toast_temp_1'
] as const;

/** ClickHouse 系统数据库（主进程 listDatabases 过滤；大小写敏感，两种 INFORMATION_SCHEMA 变体都存在） */
export const CLICKHOUSE_SYSTEM_DBS = [
  'system',
  'INFORMATION_SCHEMA',
  'information_schema'
] as const;

/** MySQL / MariaDB 系统数据库（主进程 listDatabases 过滤 + 渲染层选库弹窗置底展示共用，单一来源） */
export const MYSQL_SYSTEM_DBS = [
  'information_schema',
  'mysql',
  'performance_schema',
  'sys'
] as const;

/** Doris 系统数据库（主进程 listDatabases 过滤：SHOW DATABASES 含信息库与内部元数据库，非用户库） */
export const DORIS_SYSTEM_DBS = ['information_schema', 'mysql', '__internal_schema'] as const;

/**
 * TiDB 系统数据库（主进程 listDatabases 过滤）：
 * 除 MySQL 内置库外，TiDB 还会列出 `METRICS_SCHEMA`（部分版本另有 `INSPECTION_SCHEMA`）；
 * SHOW DATABASES 返回名为大写，匹配时统一小写归一。
 */
export const TIDB_SYSTEM_DBS = [
  'information_schema',
  'mysql',
  'performance_schema',
  'metrics_schema',
  'inspection_schema'
] as const;

/**
 * OceanBase MySQL 模式系统数据库（主进程 listDatabases 过滤）：
 * 多出 `oceanbase`（系统视图/内部表，如 oceanbase.__all_tenant）与 `__recyclebin`（回收站）。
 * `sys` 在 sys 租户下是 Oracle 模式内置 schema（非用户库），一并过滤。
 */
export const OCEANBASE_SYSTEM_DBS = [
  'information_schema',
  'mysql',
  'performance_schema',
  'oceanbase',
  '__recyclebin',
  // 以下为 sys 租户（root@sys）自带的 Oracle 模式内置 schema，实测 OB CE 4.4 存在；
  // 普通业务租户不出现，但开发者常先用 root@sys 建连，不过滤则库里全是噪音。
  // 代价：用户自建同名库会被隐藏（'sys' 与 MySQL 侧口径一致，均视为系统库）
  'sys',
  'lbacsys',
  'oraauditor',
  'ocs',
  'sys_external_tbs'
] as const;

/**
 * PostgreSQL 系统数据库（渲染层选库弹窗置底展示用；主进程用 pg_database.datistemplate=false
 * 过滤模板库，'postgres' 为主维护库会出现在列表、置底展示）
 */
export const PG_SYSTEM_DBS = ['postgres', 'template0', 'template1'] as const;

/** MongoDB 系统数据库（渲染层选库弹窗置底展示用；主进程 listDatabases 不过滤，全部返回） */
export const MONGO_SYSTEM_DBS = ['admin', 'config', 'local'] as const;

/**
 * 达梦系统模式（主进程 listDatabases 过滤：ALL_USERS 里除业务模式外全是内置账号/模式）。
 * 实测 DM8（V8 2026-11 构建）默认实例下：SYS / SYSAUDITOR / SYSSSO / SYSDBA，
 * 另可能带 CTISYS（透明加密）/ SYSJOB（作业）等内部模式。
 * 注意：SYSDBA 是**默认登录账号也是模式名**，不能用「系统模式」一棍子过滤——
 * 用户建表常落在 SYSDBA 模式里，过滤掉就整棵树空了，故只在有业务模式时把 SYSDBA 置后展示。
 */
export const DM_SYSTEM_SCHEMAS = ['SYS', 'SYSAUDITOR', 'SYSSSO', 'CTISYS', 'SYSJOB'] as const;

/** 数据库连接配置（可保存到本地） */
export interface DbConnectionConfig extends TlsConfigFields {
  id: string;
  name: string;
  kind: DbKind;
  host: string;
  port: number;
  user: string;
  password: string;
  /** 已选定加载的数据库（可多选，旧版单值 database 字段会自动迁移） */
  databases: string[];
  /** 各库已选定的 schema（key = 数据库名；PG/mssql 用，未配置 = 全部显示） */
  schemas?: Record<string, string[]>;
  /** 是否启用 SSL（PostgreSQL / MySQL / MariaDB / Doris / ClickHouse / Oracle：云端或安全基线要求加密时开启） */
  ssl?: boolean;
  /** 文件型数据库路径（SQLite：连接配置核心字段，代替 host/port） */
  filePath?: string;
  /**
   * 经哪个 SSH 连接建立隧道（存 SSH 连接 id，不内联凭据）。
   * 设置后连接会先在本机起一条到 host:port 的本地转发，再让驱动连本地端口，
   * 使「只能过跳板机访问的内网库」无需在外部另开隧道即可使用。
   * @see shared/types/terminal.ts 的 SshForwardRule
   */
  sshConnId?: string;
  /**
   * 所属侧栏分组 id（未设置 = 「未分组」）。
   * 旧配置没有该字段，读取时按未分组展示，无需迁移。
   */
  groupId?: string;
}

/** 连接测试 / 建立连接的结果 */
export interface DbConnectResult {
  ok: boolean;
  /** 连接错误信息（ok 为 false 时） */
  error?: string;
}

/** 新建数据库的结果 */
export interface DbCreateResult {
  ok: boolean;
  /** 失败原因（ok 为 false 时） */
  error?: string;
}

/** MongoDB 文档/集合/库写操作类型 */
export type MongoWriteOp =
  'insert' | 'update' | 'delete' | 'createCollection' | 'dropCollection' | 'dropDatabase';

/**
 * MongoDB 文档写操作载荷（渲染层约定结构，约束主/渲染两端一致，防止参数错位）。
 * insert = 整文档；update = { _id, doc }；delete = { _id }；集合/库管理 = null。
 */
export type MongoWritePayload =
  | Record<string, unknown>
  | { _id: unknown; doc: Record<string, unknown> }
  | { _id: unknown }
  | null;

/**
 * Elasticsearch 文档写操作载荷（同上约定）。
 * insert = 整文档；update = { _id, doc }；delete = { _id }；deleteIndex = null。
 * 注意 ES 的 _id 恒为 string（元数据字段）。
 */
export type EsWritePayload =
  Record<string, unknown> | { _id: string; doc: Record<string, unknown> } | { _id: string } | null;

/** MongoDB 文档写操作结果 */
export interface MongoWriteResult {
  ok: boolean;
  /** 受影响文档数（insert=插入数，update=修改数，delete=删除数） */
  count?: number;
  error?: string;
}

/** Elasticsearch 文档写操作结果 */
export interface EsWriteResult {
  ok: boolean;
  /** 受影响文档数（index=1，update=1，delete=1） */
  count?: number;
  error?: string;
}

/** 数据库/表列表结果（带错误信息，便于侧栏展示原因） */
export interface DbListResult {
  ok: boolean;
  items: string[];
  error?: string;
  /** 列表因数量上限被截断（如 Redis 键较多只返回前 N 个），渲染层树可提示「仅显示前 N 个」 */
  truncated?: boolean;
}

/** 表字段信息（列名 + 类型 + 注释 + 主键信息） */
export interface DbFieldInfo {
  name: string;
  type: string;
  comment: string;
  /** 是否主键列（表头显示钥匙图标） */
  isPrimary?: boolean;
  /** 该列在主键中的序号（1 起；联合主键每列递增，单列主键为 1） */
  primaryOrder?: number;
  /** 是否自增列（新增数据时自动生成，无需填写） */
  isAutoIncrement?: boolean;
}

/** 表字段列表结果 */
export interface DbFieldsResult {
  ok: boolean;
  fields: DbFieldInfo[];
  error?: string;
}

/** 表注释结果（标签栏在表名旁展示） */
export interface DbTableCommentResult {
  ok: boolean;
  /** 表注释（可能为空字符串） */
  comment: string;
  error?: string;
}

/** 表 DDL（建表语句）结果 */
export interface DbDdlResult {
  ok: boolean;
  sql: string;
  error?: string;
}

/** 查询执行结果 */
export interface DbQueryResult {
  ok: boolean;
  /** 列名（查询类语句有值） */
  fields: string[];
  /** 数据行（已序列化为 JSON 安全结构） */
  rows: Record<string, unknown>[];
  /** 行数（查询 = 结果行数；增删改 = 受影响行数） */
  rowCount: number;
  durationMs: number;
  error?: string;
  /**
   * 本次查询是否由用户中断（ok 为 false 且此标记为 true 时，error 为「查询已取消」提示文案）。
   * 与真正的失败区分开：渲染层据此显示中性提示而非红色错误。
   */
  cancelled?: boolean;
  /** 是否还有更多数据（MongoDB/ES 分页时由主进程判断） */
  hasMore?: boolean;
  /** ES 聚合（aggs）桶结果：DSL 含 aggs 时透传展示，避免静默丢弃 */
  aggregations?: Record<string, unknown>;
}

/** 数据库查询选项（分页：offset 用于 MongoDB/ES 的加载更多） */
export interface DbQueryOptions {
  offset?: number;
  /**
   * ClickHouse 会话 id（SQL 控制台按标签持有稳定会话）：
   * 带 session_id 的请求（含 USE 切库）在服务端共享同一会话状态，控制台切库在该会话内生效。
   * 其余类型忽略。
   */
  sessionId?: string;
  /**
   * 目标库（仅 PostgreSQL 使用，其余类型忽略）。
   *
   * PostgreSQL 的一条会话只能绑定一个库（`USE` 不存在、也不能跨库查询），
   * 故浏览 / 查询其它库时由连接层按需另开该库的辅助连接执行（见 connPostgres.ts）。
   * 省略或等于当前绑定库时走主连接。
   */
  database?: string;
  /**
   * 取消标识（IPC 层字段，驱动忽略）：标记本次查询由哪个界面发起，
   * 取消时按它精确定位——同一连接上可能同时跑着不同视图的查询，
   * 没有它就只能取消队首，会误伤其它视图的查询。
   * 约定形如 `console:<控制台 id>` / `table:<连接 id>:<库>:<表>`。
   */
  cancelKey?: string;
}

/**
 * 数据库类型族：驱动视图分发 / 树形结构 / 写操作语义的单一事实源。
 * relational=表数据视图（SQL 方言）；redis=Key 视图；doc=文档集合视图（MongoDB/ES 共用）；
 * ts=时序数据只读预览视图（InfluxDB：Flux 方言，无行编辑语义）。
 */
export type DbFamily = 'relational' | 'redis' | 'doc' | 'ts';

/** 库级节点语义：database=数据库/集合容器 / index=ES 索引 / db-number=Redis db 编号（决定 db 节点右键动作与双击行为） */
export type DbNodeKind = 'database' | 'index' | 'db-number';

/** 连接表单「数据库」字段形态：database=名称输入 / schema=模式名输入（达梦）/ db-number=Redis db 编号 / service-name=Oracle 服务名 / none=无（ES 索引即顶层、SQLite 文件即库） */
export type DbDatabaseField = 'database' | 'schema' | 'db-number' | 'service-name' | 'none';

/**
 * 数据库类型能力矩阵：把散落在渲染层各处的逐 kind 分支（右键菜单 / 树形分组 / 视图分发 /
 * 表单字段 / SQL 控制台开关）收敛为单一事实源。新增类型时只需登记本矩阵 + DB_KINDS，
 * 不再逐处维护 kind 列表（主进程后续可复用 family / hasSchemas 等做按协议族分组）。
 */
export interface DbKindCapabilities {
  /** 类型族（视图分发与树形结构的首要依据） */
  family: DbFamily;
  /** 库级节点语义（db 节点右键 / 双击行为） */
  nodeKind: DbNodeKind;
  /** 是否有 schema 层级（PostgreSQL / SQL Server：树按 schema 分组 + 选 schema 按钮 + db 节点不建表） */
  hasSchemas: boolean;
  /** 无 schema 层级类型的默认 schema（仅 hasSchemas 类型有值：PG→public、mssql→dbo，旧缓存回退用） */
  defaultSchema?: 'public' | 'dbo';
  /** 是否支持 SQL 控制台（有 SQL 方言；mongo/es/redis 无） */
  canSqlConsole: boolean;
  /** 是否提供「新建数据库」操作（SQLite 文件即库无；Redis 弹窗会提示无需创建） */
  canCreateDatabase: boolean;
  /** 是否支持建表（关系型；PG/MSSQL 的建表入口在 schema 节点而非 db 节点） */
  canCreateTable: boolean;
  /** 是否支持删除数据库（SQLite 文件即库、Oracle schema 即用户，不支持） */
  canDropDatabase: boolean;
  /** 是否支持清空表（仅关系型；视图/物化视图由主进程按对象类型拒绝） */
  canTruncateTable: boolean;
  /** 是否支持删除表/集合/Key（ES 的索引即 db 层，无表节点，不支持） */
  canDropTable: boolean;
  /** 库级节点名称（db 节点右键/弹窗文案：数据库 / 索引 / Key） */
  dbNodeName: string;
  /** 表级节点名称（表节点右键文案：表 / 集合 / Key） */
  tableNodeName: string;
  /** 连接表单「数据库」字段形态 */
  databaseField: DbDatabaseField;
  /** 连接表单是否展示 SSL 开关（云端实例常强制 SSL；mssql 的 ssl 由连接串导入设置，不展示开关） */
  supportsSsl: boolean;
  /** 连接串导入时是否解析 SSL 参数（PG/MSSQL/ClickHouse 的连接串可携带 sslmode/encrypt/ssl） */
  connStrSsl: boolean;
}

/**
 * 支持自定义 CA / 客户端证书（mTLS）的数据库类型。
 * 驱动能力差异：Oracle thin 模式的 TLS 由连接串 ssl 参数控制，无法下发 PEM 证书。
 * 主进程（连接参数组装、连接池指纹比较）与渲染层（表单展示）共用本清单，避免两处漂移。
 */
export const DB_TLS_CERT_KINDS: ReadonlySet<DbKind> = new Set<DbKind>([
  'mysql',
  'mariadb',
  'doris',
  'tidb',
  'oceanbase',
  'postgres',
  'mssql',
  'clickhouse',
  'influxdb'
]);

/** 全部类型能力矩阵（Record 约束：新增 DbKind 而漏登记时编译期报错） */
export const DB_KIND_CAPABILITIES: Record<DbKind, DbKindCapabilities> = {
  mysql: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: false
  },
  // MariaDB / Doris 与 MySQL 协议兼容，能力与 mysql 完全一致（与 isMysqlFamily 同语义）
  mariadb: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: false
  },
  doris: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: false
  },
  // TiDB / OceanBase（MySQL 模式）与 MySQL 协议兼容，能力与 mysql 完全一致（与 isMysqlFamily 同语义）
  tidb: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: false
  },
  oceanbase: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: false
  },
  postgres: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: true,
    defaultSchema: 'public',
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: true
  },
  oracle: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: false,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'service-name',
    supportsSsl: true,
    connStrSsl: false
  },
  // 达梦 DM8：单实例多模式，UI 的「库」= 模式（schema）；建库即 CREATE SCHEMA，删库即 DROP SCHEMA。
  // SSL 不支持：dmdb 只接受证书目录（sslPath），无 PEM 通道，不展示开关（宁可没有，不做假支持）。
  dm: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '模式',
    tableNodeName: '表',
    databaseField: 'schema',
    supportsSsl: false,
    connStrSsl: false
  },
  mssql: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: true,
    defaultSchema: 'dbo',
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: false,
    connStrSsl: true
  },
  clickhouse: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: true,
    canCreateTable: true,
    canDropDatabase: true,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'database',
    supportsSsl: true,
    connStrSsl: true
  },
  // InfluxDB：时序库，Bucket=库节点、Measurement=表节点；查询走 Flux 控制台，
  // 数据只读预览（时序点不可行内编辑）。Bucket/Measurement 均由写入隐式创建，
  // 管理操作（建删 Bucket）不在客户端范围（需 InfluxDB UI / CLI / 管理 API）。
  influxdb: {
    family: 'ts',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: false,
    canCreateTable: false,
    canDropDatabase: false,
    canTruncateTable: false,
    canDropTable: false,
    dbNodeName: 'Bucket',
    tableNodeName: 'Measurement',
    // 无连接级「数据库」概念：Bucket 在连接后由 buckets() 动态列出，
    // 不能也不该在连接表单里预填（填了不会生效，属误导）
    databaseField: 'none',
    supportsSsl: true,
    // 连接串支持 ssl=true/false 显式指定（connectionString.ts 有对应解析分支），必须放行回填，
    // 否则粘贴带 ?ssl=true 的连接串会静默降级为明文 HTTP 传输 Token
    connStrSsl: true
  },
  sqlite: {
    family: 'relational',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: true,
    canCreateDatabase: false,
    canCreateTable: true,
    canDropDatabase: false,
    canTruncateTable: true,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '表',
    databaseField: 'none',
    supportsSsl: false,
    connStrSsl: false
  },
  redis: {
    family: 'redis',
    nodeKind: 'db-number',
    hasSchemas: false,
    canSqlConsole: false,
    canCreateDatabase: true,
    canCreateTable: false,
    canDropDatabase: false,
    canTruncateTable: false,
    canDropTable: true,
    dbNodeName: 'Key',
    tableNodeName: 'Key',
    databaseField: 'db-number',
    supportsSsl: false,
    connStrSsl: false
  },
  mongodb: {
    family: 'doc',
    nodeKind: 'database',
    hasSchemas: false,
    canSqlConsole: false,
    canCreateDatabase: true,
    canCreateTable: false,
    canDropDatabase: false,
    canTruncateTable: false,
    canDropTable: true,
    dbNodeName: '数据库',
    tableNodeName: '集合',
    databaseField: 'database',
    supportsSsl: false,
    connStrSsl: false
  },
  es: {
    family: 'doc',
    nodeKind: 'index',
    hasSchemas: false,
    canSqlConsole: false,
    canCreateDatabase: true,
    canCreateTable: false,
    canDropDatabase: false,
    canTruncateTable: false,
    canDropTable: false,
    dbNodeName: '索引',
    tableNodeName: '索引',
    databaseField: 'none',
    supportsSsl: false,
    connStrSsl: false
  }
};

/** 按类型取能力矩阵（防御性回退到 MySQL：与 dbKindMeta 的未匹配回退语义一致） */
export function dbKindCapabilities(kind: DbKind): DbKindCapabilities {
  return DB_KIND_CAPABILITIES[kind] ?? DB_KIND_CAPABILITIES.mysql;
}

/** 导入时的列映射（源文件列 → 目标表列） */
export interface DbImportColumnMapping {
  /** 源文件表头列名 */
  source: string;
  /** 目标表列名；空串表示忽略该列 */
  target: string;
}

/**
 * 数据导入请求。
 *
 * 行数据在渲染层解析（CSV/Excel 都在渲染层完成），主进程只负责分批写入——
 * 这样既避免把整个文件内容经 IPC 传递，也避免逐行 IPC 往返。
 * 单次请求的行数与字节数上限见 db/validate.ts。
 */
export interface DbImportRequest {
  connectionId: string;
  database?: string;
  schema?: string;
  table: string;
  /** 列映射（顺序即 INSERT 的列顺序；target 为空的映射会被忽略） */
  mappings: DbImportColumnMapping[];
  /** 行数据（每行元素按 mappings 顺序对应；未提供值的列用 null） */
  rows: string[][];
  /** append=追加写入；truncate=先清空目标表再写入 */
  mode: 'append' | 'truncate';
  /** 每批写入行数（主进程会 clamp 到安全范围） */
  batchSize?: number;
}

/** 数据导入结果 */
export interface DbImportResult {
  ok: boolean;
  /** 成功写入的行数 */
  inserted: number;
  /** 失败时已写入的行数（用于提示用户数据可能部分落库） */
  done?: number;
  error?: string;
}
