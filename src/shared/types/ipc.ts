import type { RuntimeInfo } from './runtime';

/** IPC 通道名：集中管理，渲染进程与主进程共用 */
export const IpcChannels = {
  /** 获取应用信息（版本 / 平台 / 运行时版本） */
  APP_GET_INFO: 'app:get-info',
  /** 获取更新日志（CHANGELOG.md 内容） */
  APP_GET_CHANGELOG: 'app:get-changelog',
  /** 检查更新（拉取 Gitee 上 version.json 比对版本号） */
  APP_CHECK_UPDATE: 'app:check-update',
  /** 打开更新下载页（系统浏览器，主进程校验 http/https） */
  APP_OPEN_UPDATE_PAGE: 'app:open-update-page',
  /** 内置下载新版本完整安装包（进度走 UPDATE_DOWNLOAD_PROGRESS 事件） */
  APP_DOWNLOAD_UPDATE: 'app:download-update',
  /** 主进程 → 渲染进程：更新下载/应用进度推送 */
  UPDATE_DOWNLOAD_PROGRESS: 'update:download-progress',
  /** 更新 Windows 系统窗口按钮 overlay 配色（跟随主题切换） */
  WINDOW_SET_TITLEBAR_THEME: 'window:set-titlebar-theme',
  // 通用键值存储（主进程 userData 文件，跨端口/打包后持久）
  STORE_LOAD: 'store:load',
  /** 批量读取（启动同步多键时省去逐键 IPC 往返） */
  STORE_LOAD_MANY: 'store:load-many',
  /**
   * 按前缀枚举读取（动态键的启动恢复：`ssh.forwards.<connId>` 这类键名事先不可知，
   * 只能由主进程扫目录反查——否则它们写得到磁盘、换 origin 后却永远读不回来）。
   */
  STORE_LOAD_PREFIX: 'store:load-prefix',
  STORE_SAVE: 'store:save',
  // 网络代理（主进程统一出网出口，见 main/proxy.ts）
  /** 测试当前代理配置的连通性（走与真实请求相同的出网路径；仅测试，不改动配置） */
  PROXY_TEST: 'proxy:test',
  /** 发送 HTTP 请求（主进程执行，规避 CORS） */
  API_SEND_REQUEST: 'api:send-request',
  /** 导出请求到 JSON 文件（保存对话框） */
  API_EXPORT_REQUEST: 'api:export-request',
  /** 从 JSON 文件导入请求（打开对话框） */
  API_IMPORT_REQUEST: 'api:import-request',
  /** 列出 Cookie jar（按域名分组，主进程维护） */
  API_LIST_COOKIES: 'api:list-cookies',
  /** 清空 Cookie jar（可按域名；不传域名则清空全部） */
  API_CLEAR_COOKIES: 'api:clear-cookies',
  /** 执行前置/后置脚本（主进程 node:vm 沙箱，带超时与无 require） */
  API_RUN_SCRIPT: 'api:run-script',
  /** 选择文本文件并返回其内容（OpenAPI YAML/JSON 导入；解析在渲染层完成） */
  API_PICK_TEXT_FILE: 'api:pick-text-file',
  /** 建立 WebSocket 连接（主进程维护连接，规避浏览器限制） */
  WS_CONNECT: 'ws:connect',
  /** 通过已建立的 WebSocket 发送消息 */
  WS_SEND: 'ws:send',
  /** 关闭 WebSocket 连接 */
  WS_CLOSE: 'ws:close',
  /** 主进程 → 渲染进程：WebSocket 状态/消息事件推送 */
  WS_EVENT: 'ws:event',
  /** 建立 SSE 连接（主进程 fetch 流式转发，规避 CORS） */
  SSE_CONNECT: 'sse:connect',
  /** 关闭 SSE 连接 */
  SSE_CLOSE: 'sse:close',
  /** 主进程 → 渲染进程：SSE 状态/消息事件推送 */
  SSE_EVENT: 'sse:event',
  /** 测试数据库连接 */
  DB_TEST: 'db:test',
  /** 下载/就绪数据库驱动到统一管理目录 */
  DB_ENSURE_DRIVER: 'db:ensure-driver',
  /** 列出已安装的数据库驱动 */
  DB_LIST_DRIVERS: 'db:list-drivers',
  /** 列出主进程已建立的数据库连接（连接池 id 列表，侧栏状态点同步用） */
  DB_LIST_CONNECTED: 'db:list-connected',
  /** 主进程 → 渲染进程：数据库连接池变化推送（连接建立/断开/服务端掉线，负载为连接 id 列表） */
  DB_CONNECTED_CHANGED: 'db:connected-changed',
  /** 列出连接下的数据库 */
  DB_LIST_DATABASES: 'db:list-databases',
  /** 列出数据库下的表 */
  DB_LIST_TABLES: 'db:list-tables',
  /** 列出数据库下的 schema（PostgreSQL / SQL Server；MySQL 等无 schema 概念返回空） */
  DB_LIST_SCHEMAS: 'db:list-schemas',
  /** 列出表的字段（名称 / 类型 / 注释） */
  DB_LIST_FIELDS: 'db:list-fields',
  /** 获取表注释（标签栏展示用） */
  DB_GET_TABLE_COMMENT: 'db:get-table-comment',
  /** 获取表 DDL（建表语句） */
  DB_GET_DDL: 'db:get-ddl',
  /** 建立数据库连接（连接常驻主进程，按 id 管理） */
  DB_CONNECT: 'db:connect',
  /** 查询连接是否已建立（切换表标签时避免重复自动连接） */
  DB_IS_CONNECTED: 'db:is-connected',
  /** 断开数据库连接 */
  DB_DISCONNECT: 'db:disconnect',
  /** 新建数据库（MySQL/PG 建库、MongoDB 建集合隐式建库、ES 建索引） */
  DB_CREATE_DATABASE: 'db:create-database',
  /**
   * 释放某库的跨库连接（PostgreSQL 专用）：删库前调用，否则辅助连接占着该库会让
   * DROP DATABASE 报「数据库正被访问」。其余类型为空操作。
   */
  DB_RELEASE_DATABASE: 'db:release-database',
  /** 选择 SQLite 数据库文件（文件对话框，返回 .db 文件路径；取消返回空串） */
  DB_PICK_SQLITE_FILE: 'db:pick-sqlite-file',
  /** MongoDB 文档写操作（insert / update / delete） */
  DB_MONGO_WRITE: 'db:mongo-write',
  /** Elasticsearch 文档写操作（index / update / delete） */
  DB_ES_WRITE: 'db:es-write',
  /** 在已连接的数据库上执行 SQL */
  DB_QUERY: 'db:query',
  /** 中断该连接上正在执行的查询（不支持中断的类型返回明确错误，见 CANCELABLE_DB_KINDS） */
  DB_CANCEL_QUERY: 'db:cancel-query',
  /** 批量导入行数据到表（CSV/Excel 导入向导；主进程分批写入，避免逐行 IPC） */
  DB_IMPORT_ROWS: 'db:import-rows',
  /** 加密敏感字符串（safeStorage；通用安全通道，供 db/ssh/mq/api 凭据共用） */
  SECURITY_ENCRYPT_SECRET: 'security:encrypt-secret',
  /** 解密敏感字符串（key 为存储用途白名单，防越权还原） */
  SECURITY_DECRYPT_SECRET: 'security:decrypt-secret',
  /** 查询系统安全存储（safeStorage）是否可用（不可用时凭据将无法加密落盘） */
  SECURITY_ENCRYPTION_AVAILABLE: 'security:encryption-available',
  /** 测试 SSH 连接 */
  SSH_TEST: 'ssh:test',
  /** 建立 SSH 连接（连接常驻主进程，按 id 管理） */
  SSH_CONNECT: 'ssh:connect',
  /** 查询 SSH 连接是否已建立 */
  SSH_IS_CONNECTED: 'ssh:is-connected',
  /** 断开 SSH 连接 */
  SSH_DISCONNECT: 'ssh:disconnect',
  /** 启动 SSH 交互 shell 会话 */
  SSH_SHELL_START: 'ssh:shell-start',
  /** 写入 shell 输入（stdin） */
  SSH_SHELL_INPUT: 'ssh:shell-input',
  /** 调整 shell 终端尺寸（行列） */
  SSH_SHELL_RESIZE: 'ssh:shell-resize',
  /** 在已建立的 SSH 连接上执行单条命令（返回 stdout；监控面板/批量命令用） */
  SSH_EXEC: 'ssh:exec',
  /** 主进程 → 渲染进程：SSH 会话事件（输出/状态/错误） */
  SSH_EVENT: 'ssh:event',
  /** 查询已建立的 SSH 连接 id 列表（侧栏状态点多连接同步；挂载时拉取弥补重载丢状态） */
  SSH_LIST_CONNECTED: 'ssh:list-connected',
  /** 主进程 → 渲染进程：SSH 连接池变化（负载 = 当前在线连接 id 列表） */
  SSH_CONNECTED_CHANGED: 'ssh:connected-changed',
  /** 信任某连接上一次被拒绝的主机公钥指纹（指纹变化经人工确认后调用） */
  SSH_TRUST_HOST_KEY: 'ssh:trust-host-key',
  /** 清除某主机的公钥指纹记录（服务器重装换密钥后使用） */
  SSH_FORGET_HOST_KEY: 'ssh:forget-host-key',
  /** 列出已记录的主机公钥指纹 */
  SSH_LIST_KNOWN_HOSTS: 'ssh:list-known-hosts',
  /** SFTP：列出远程目录 */
  SFTP_LIST: 'sftp:list',
  /** SFTP：上传本地文件到远程（主进程弹选择框） */
  SFTP_UPLOAD: 'sftp:upload',
  /** SFTP：按本地路径直传列表到远程（拖拽上传，不再弹选择框） */
  SFTP_UPLOAD_PATHS: 'sftp:upload-paths',
  /** SFTP：下载远程文件到本地（主进程弹保存框） */
  SFTP_DOWNLOAD: 'sftp:download',
  /** SFTP：删除远程文件/目录 */
  SFTP_DELETE: 'sftp:delete',
  /** SFTP：新建远程目录 */
  SFTP_MKDIR: 'sftp:mkdir',
  /** SFTP：重命名远程文件/目录 */
  SFTP_RENAME: 'sftp:rename',
  /** SFTP：读取文本文件内容（用于在线预览/编辑） */
  SFTP_READ_TEXT: 'sftp:read-text',
  /** SFTP：保存文本文件内容 */
  SFTP_WRITE_TEXT: 'sftp:write-text',
  /** 取消进行中的 SFTP 传输（上传/下载；返回是否有可取消的传输） */
  SFTP_CANCEL: 'sftp:cancel',
  /** 启动端口转发（本地 -L / 远程 -R / 动态 -D）；返回实际绑定端口（0 端口时由系统分配） */
  SSH_FORWARD_START: 'ssh:forward-start',
  /** 停止端口转发（按规则 id） */
  SSH_FORWARD_STOP: 'ssh:forward-stop',
  /** 列出当前活跃的端口转发（可按连接过滤） */
  SSH_FORWARD_LIST: 'ssh:forward-list',
  /** 测试消息队列连接 */
  MQ_TEST: 'mq:test',
  /** 下载消息队列驱动（用户点击触发；从官方 npm registry 下载） */
  MQ_ENSURE_DRIVER: 'mq:ensure-driver',
  /** 列出已安装的消息队列驱动 */
  MQ_LIST_DRIVERS: 'mq:list-drivers',
  /** 建立消息队列连接（连接常驻主进程，按 id 管理） */
  MQ_CONNECT: 'mq:connect',
  /** 列出当前已建立的消息队列连接 id（多连接可同时在线；渲染层镜像连接池用） */
  MQ_LIST_CONNECTED: 'mq:list-connected',
  /** 断开消息队列连接 */
  MQ_DISCONNECT: 'mq:disconnect',
  /** 列出连接下的队列/主题/交换机 */
  MQ_LIST_DESTINATIONS: 'mq:list-destinations',
  /** 拉取最近 N 条消息（tail） */
  MQ_TAIL: 'mq:tail',
  /** 发送消息 */
  MQ_PUBLISH: 'mq:publish',
  /** 清空队列消息（purge；仅 RabbitMQ 支持） */
  MQ_PURGE: 'mq:purge',
  /** 删除单条消息（内容匹配，滚动遍历；仅 RabbitMQ 支持） */
  MQ_DELETE_MESSAGE: 'mq:delete-message',
  /** 列出交换机绑定（仅 RabbitMQ 支持） */
  MQ_LIST_BINDINGS: 'mq:list-bindings',
  /** 绑定队列到交换机（仅 RabbitMQ 支持） */
  MQ_BIND_QUEUE: 'mq:bind-queue',
  /** 解除队列与交换机的绑定（仅 RabbitMQ 支持） */
  MQ_UNBIND_QUEUE: 'mq:unbind-queue',
  /** 创建队列（仅 RabbitMQ 支持） */
  MQ_CREATE_QUEUE: 'mq:create-queue',
  /** 删除队列（仅 RabbitMQ 支持） */
  MQ_DELETE_QUEUE: 'mq:delete-queue',
  /** 创建交换机（仅 RabbitMQ 支持） */
  MQ_CREATE_EXCHANGE: 'mq:create-exchange',
  /** 删除交换机（仅 RabbitMQ 支持） */
  MQ_DELETE_EXCHANGE: 'mq:delete-exchange',
  /** 列出消费组（仅 Kafka 支持） */
  MQ_LIST_CONSUMER_GROUPS: 'mq:list-consumer-groups',
  /** 查看消费组详情：成员、各分区位点与堆积量（仅 Kafka 支持） */
  MQ_DESCRIBE_CONSUMER_GROUP: 'mq:describe-consumer-group',
  /** 重置消费组位点（仅 Kafka 支持；危险操作，调用方须二次确认） */
  MQ_RESET_OFFSETS: 'mq:reset-offsets',
  /** MQ 事件推送（连接被服务端断开等，主进程 → 渲染层） */
  MQ_EVENT: 'mq:event',
  /** 采集 MQ 监控指标（按类型能力降级，取不到的指标附说明） */
  MQ_METRICS: 'mq:metrics',
  /** MQ 连接池变化广播（负载为当前在线连接 id 列表，主进程 → 渲染层） */
  MQ_CONNECTED_CHANGED: 'mq:connected-changed',
  /** 下载 Kubernetes 驱动（用户点击触发；从官方 npm registry 下载） */
  K8S_ENSURE_DRIVER: 'k8s:ensure-driver',
  /** 检查 Kubernetes 驱动是否已安装 */
  K8S_DRIVER_READY: 'k8s:driver-ready',
  /** 读取 kubeconfig 中的上下文列表 */
  K8S_LIST_CONTEXTS: 'k8s:list-contexts',
  /** 切换当前上下文 */
  K8S_SET_CONTEXT: 'k8s:set-context',
  /** 获取集群信息（版本/server） */
  K8S_CLUSTER_INFO: 'k8s:cluster-info',
  /** 列出命名空间 */
  K8S_LIST_NAMESPACES: 'k8s:list-namespaces',
  /** 列出 Pod */
  K8S_LIST_PODS: 'k8s:list-pods',
  /** 列出 Deployment */
  K8S_LIST_DEPLOYMENTS: 'k8s:list-deployments',
  /** 列出 Service */
  K8S_LIST_SERVICES: 'k8s:list-services',
  /** 读取 Pod 日志 */
  K8S_POD_LOGS: 'k8s:pod-logs',
  /** 删除 Pod */
  K8S_DELETE_POD: 'k8s:delete-pod',
  /** 检查 DB/MQ 驱动更新（官方 npm 元数据比对磁盘版本；设置页驱动管理用） */
  DRIVER_CHECK_UPDATES: 'drivers:check-updates',
  /** 更新单个驱动到范围内最高版本（force 重装；module ∈ db/mq，kind 为对应 DbKind/MqKind） */
  DRIVER_UPDATE: 'drivers:update',
  /** 保存内容区背景图片（dataURL → userData/background.<ext>），返回可加载的协议 URL */
  BG_SAVE: 'bg:save',
  /** 移除内容区背景图片 */
  BG_REMOVE: 'bg:remove',
  /** 读取当前背景图片 URL（无则 null） */
  BG_GET: 'bg:get',
  /** 导出全部配置为单个 JSON 文件（保存对话框；凭据按密文导出） */
  CONFIG_EXPORT_ALL: 'config:export-all',
  /** 选择并读取配置文件内容（导入；解析与写入由渲染层完成） */
  CONFIG_IMPORT_FILE: 'config:import-file'
} as const;

/**
 * 通道名的字面量联合类型（`'app:get-info' | 'db:query' | …`）。
 * 用途：`preload` 的统一 `invoke` 用它约束首参，拼错通道名在**编译期**报错，
 * 而不是等到运行时 `ipcRenderer.invoke` 抛「No handler registered for 'xxx'」。
 */
export type IpcChannelName = (typeof IpcChannels)[keyof typeof IpcChannels];

/** 应用信息：运行时信息 + 应用版本 */
export interface AppInfo extends RuntimeInfo {
  version: string;
}

/** 更新日志读取结果 */
export interface AppChangelogResult {
  ok: boolean;
  content: string;
  error?: string;
}

/**
 * 检查更新结果。
 * ok=false 表示拉取/解析 version.json 失败（网络不可达、格式错误等），
 * hasUpdate=true 时 url 为下载页直链（version.json 提供，缺失则用默认发布页）。
 */
export interface UpdateCheckResult {
  ok: boolean;
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  /** 本次更新说明（version.json 的 notes 字段，可为空） */
  notes?: string;
  /** 下载页地址（version.json 的 url 字段，可为空） */
  url?: string;
  error?: string;
}

/**
 * 代理连通性测试结果（设置页「测试连接」）。
 * 测试走与真实请求完全相同的出网路径（main/proxy.ts 的 proxyFetch），
 * 因此 ok=true 等价于「代理配置真的能出网」，而不只是「配置格式正确」。
 */
/**
 * 代理连通性测试入参：由设置页直接传入表单**当前**值。
 * 不读主进程存储的原因有二：
 * 1. 测试不该有副作用（若先落盘再测，一次点击就改了持久化配置，还要处理防抖时序）；
 * 2. 文本字段走 500ms 防抖，改完立刻点测试时存储里还是旧值，会测出与界面不符的结果。
 * password 传 `enc:` 密文（与其它凭据一致：明文只存在于渲染层与解密后的主进程内存）。
 */
export interface ProxyTestInput {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  /** 代理密码密文（`enc:` 前缀）；无密码为空串 */
  password: string;
}

export interface ProxyTestResult {
  ok: boolean;
  /** 测试时是否处于「已启用代理」状态（false 表示这次实际是直连测试） */
  proxyEnabled: boolean;
  /** 生效的代理地址（未启用时为空串） */
  proxyUrl: string;
  /** 实际请求的目标地址 */
  target: string;
  /** HTTP 状态码（请求成功到达服务端时才有） */
  status?: number;
  durationMs: number;
  error?: string;
}

/** 更新下载/安装进度（主进程 → 渲染进程事件负载） */
export type UpdateDownloadProgress = {
  /**
   * downloading=下载中；done=下载完成（随后自动进入 installing）；
   * installing=正在静默安装并重启；elevating=等待用户在 UAC 弹窗中确认管理员授权；
   * error=下载失败；install-error=自动安装失败
   */
  status: 'downloading' | 'done' | 'installing' | 'elevating' | 'error' | 'install-error';
  /** 已下载字节数 */
  received: number;
  /** 总字节数（服务器未给 Content-Length 时为 0） */
  total: number;
  /** 百分比 0-100 */
  percent: number;
  /** 下载完成后的安装包路径 */
  path?: string;
  error?: string;
};

/** 内置下载启动结果 */
export interface UpdateDownloadResult {
  ok: boolean;
  error?: string;
}

/** 驱动归属模块（设置页驱动管理清单；K8s 模块已隐藏、无品牌图标，不在清单内） */
export type DriverModule = 'db' | 'mq';

/** 单个驱动在官方 npm 源上的版本状态（清单一条） */
export interface DriverUpdateInfo {
  module: DriverModule;
  /** DbKind / MqKind（渲染层据此映射品牌图标与中文名） */
  kind: string;
  /** 官方 npm 包名 */
  package: string;
  /** 磁盘上已安装版本（未安装为 null） */
  installed: string | null;
  /** registry 版本范围内最高版本（元数据拉取失败为 null） */
  latestInRange: string | null;
  /** 已安装且 installed < latestInRange（未安装不算「可更新」） */
  canUpdate: boolean;
  /** dist-tags.latest（超出范围的新 major 须随应用升级，仅作提示） */
  latestOverall?: string;
  /** 该驱动检查失败原因（短文案，行内展示；单驱动容错，不影响其他条目） */
  error?: string;
  /** 失败归类：network=连不上源（可换镜像/代理解决），other=其它（包不存在、元数据异常等） */
  errorKind?: 'network' | 'other';
  /** 原始错误详情（悬浮提示 / 展开查看；不直接铺在列表里） */
  errorDetail?: string;
}

/** 驱动下载源（设置项 drivers.registry 的取值；official=官方源，mirror=国内镜像） */
export type DriverRegistryPreset = 'official' | 'mirror';

/** 单个驱动的更新/下载结果（error 为短文案，errorDetail 保留原始错误供悬浮查看） */
export interface DriverActionResult {
  ok: boolean;
  error?: string;
  errorDetail?: string;
}

/** 驱动更新检查结果（整体失败时 ok=false + error；单驱动失败在其自身 error 字段） */
export interface DriverUpdateCheckResult {
  ok: boolean;
  drivers: DriverUpdateInfo[];
  /** 本次实际使用的源地址（渲染层展示「检查源」，换镜像后可见变化） */
  registry: string;
  error?: string;
}
