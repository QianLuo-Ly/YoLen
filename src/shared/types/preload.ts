import type {
  AppChangelogResult,
  AppInfo,
  DriverActionResult,
  DriverModule,
  DriverRegistryPreset,
  DriverUpdateCheckResult,
  ProxyTestInput,
  ProxyTestResult,
  UpdateDownloadProgress,
  UpdateDownloadResult,
  UpdateCheckResult
} from './ipc';
import type { TitleBarThemeColors } from './theme';
import type {
  ApiCookie,
  ApiFileResult,
  ApiImportResult,
  ApiRequestData,
  ApiRequestItem,
  ApiResponseResult,
  ApiScriptInput,
  ApiScriptResult,
  KeyValuePair,
  SseEvent,
  WebSocketEvent
} from './api';
import type {
  DbConnectResult,
  DbConnectionConfig,
  DbCreateResult,
  DbDdlResult,
  DbFieldsResult,
  DbImportRequest,
  DbImportResult,
  DbKind,
  DbListResult,
  DbQueryOptions,
  DbQueryResult,
  DbTableCommentResult,
  EsWritePayload,
  EsWriteResult,
  MongoWriteOp,
  MongoWritePayload,
  MongoWriteResult
} from './db';
import type {
  SftpItem,
  SftpResult,
  SshConnectResult,
  SshConnectionConfig,
  SshEvent,
  SshForwardResult,
  SshForwardRule,
  SshForwardStatus
} from './terminal';

/** SFTP 批量上传结果：逐文件容错，failed 携带失败清单（单个失败不中止整批） */
export interface SftpUploadResultData {
  uploaded: number;
  failed: Array<{ name: string; error: string }>;
  /** 用户中途取消（已完成的文件保留） */
  cancelled?: boolean;
}
import type {
  MqBinding,
  MqConnectResult,
  MqConnectionConfig,
  MqConsumerGroup,
  MqConsumerGroupDetail,
  MqDeleteResult,
  MqDestination,
  MqEvent,
  MqExchangeType,
  MqKind,
  MqMetricsSnapshot,
  MqOffsetResetMode,
  MqPublishResult,
  MqResetOffsetsResult,
  MqTailResult
} from './mq';
import type {
  K8sActionResult,
  K8sClusterInfo,
  K8sContext,
  K8sDeploymentSummary,
  K8sPodSummary,
  K8sServiceSummary
} from './k8s';
import type { ConfigExportBundle, ConfigExportResult } from './config-transfer';

/**
 * preload 通过 contextBridge 暴露的全局 API（window.yolen）类型，**单一事实源**：
 * - 渲染层：`env.d.ts` 的 `Window.yolen` 直接引用本接口；
 * - preload：`api` 对象用 `satisfies YolenApi` 双向校验（缺方法 / 多方法 / 签名不符都编译报错）。
 * 新增 preload 方法时只需改 api.ts，本接口与 env.d.ts 由编译器强制同步，杜绝双份手写漂移。
 */
export interface YolenApi {
  platform: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
  getAppInfo: () => Promise<AppInfo>;
  getChangelog: () => Promise<AppChangelogResult>;
  checkUpdate: () => Promise<UpdateCheckResult>;
  openUpdatePage: (url: string) => Promise<void>;
  /** 内置下载新版本完整安装包（进度经 onUpdateDownloadProgress 推送；下完自动静默安装并重启） */
  downloadUpdate: () => Promise<UpdateDownloadResult>;
  onUpdateDownloadProgress: (listener: (progress: UpdateDownloadProgress) => void) => () => void;
  saveBackground: (dataUrl: string) => Promise<string>;
  removeBackground: () => Promise<void>;
  getBackground: () => Promise<string | null>;
  setTitleBarTheme: (colors: TitleBarThemeColors) => Promise<void>;
  loadStore: (key: string) => Promise<unknown>;
  /** 批量读取主进程键值存储（键不存在时结果中无该键） */
  loadStoreMany: (keys: string[]) => Promise<Record<string, unknown>>;
  /** 按前缀读取动态键（键名为 `前缀 + 后缀`，渲染层事先不知道该后缀） */
  loadStorePrefix: (prefix: string) => Promise<Record<string, unknown>>;
  saveStore: (key: string, value: unknown) => Promise<void>;
  /** 测试代理配置连通性（走与真实请求相同的出网路径；入参为待测配置，不读取也不改动存储） */
  testProxy: (input: ProxyTestInput) => Promise<ProxyTestResult>;
  sendApiRequest: (request: ApiRequestData) => Promise<ApiResponseResult>;
  exportApiRequest: (data: ApiRequestItem) => Promise<ApiFileResult>;
  importApiRequest: () => Promise<ApiImportResult>;
  /** 列出主进程维护的 Cookie jar（按域名分组；值已脱敏，不回显明文） */
  listApiCookies: () => Promise<{ ok: boolean; cookies: ApiCookie[]; error?: string }>;
  /** 清空 Cookie jar；传 domain 只清该域名（含其子域） */
  clearApiCookies: (domain?: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 执行前置/后置脚本（主进程 node:vm 沙箱，带超时；脚本可用 pm.variables / pm.request / pm.response）。
   * 返回执行后的变量集合与（前置脚本可能改写的）请求。
   */
  runApiScript: (input: ApiScriptInput) => Promise<ApiScriptResult>;
  /** 选择文本文件并返回内容（OpenAPI YAML/JSON 导入用；解析在渲染层完成） */
  pickApiTextFile: () => Promise<{ ok: boolean; name?: string; text?: string; error?: string }>;
  connectWebSocket: (url: string, connectionId: string) => Promise<void>;
  sendWebSocket: (connectionId: string, data: string) => Promise<void>;
  closeWebSocket: (connectionId: string) => Promise<void>;
  onWebSocketEvent: (listener: (event: WebSocketEvent) => void) => () => void;
  connectSse: (
    url: string,
    headers: KeyValuePair[],
    connectionId: string
  ) => Promise<{ ok: boolean }>;
  closeSse: (connectionId: string) => Promise<void>;
  onSseEvent: (listener: (event: SseEvent) => void) => () => void;
  testDb: (config: DbConnectionConfig) => Promise<DbConnectResult>;
  ensureDbDriver: (kind: DbKind) => Promise<{ ok: boolean; error?: string }>;
  listDbDrivers: () => Promise<DbKind[]>;
  listDbConnected: () => Promise<string[]>;
  onDbConnectedChanged: (listener: (ids: string[]) => void) => () => void;
  listDbDatabases: (id: string) => Promise<DbListResult>;
  listDbTables: (id: string, database: string) => Promise<DbListResult>;
  listDbSchemas: (id: string, database: string) => Promise<DbListResult>;
  listDbFields: (
    id: string,
    database: string,
    table: string,
    schema?: string
  ) => Promise<DbFieldsResult>;
  getDbTableComment: (
    id: string,
    database: string,
    table: string,
    schema?: string
  ) => Promise<DbTableCommentResult>;
  getDbDdl: (id: string, database: string, table: string, schema?: string) => Promise<DbDdlResult>;
  encryptSecret: (plain: string) => Promise<string>;
  decryptSecret: (key: string, value: string) => Promise<string>;
  isEncryptionAvailable: () => Promise<boolean>;
  connectDb: (config: DbConnectionConfig) => Promise<DbConnectResult>;
  isDbConnected: (id: string) => Promise<boolean>;
  disconnectDb: (id: string) => Promise<void>;
  createDb: (id: string, name: string) => Promise<DbCreateResult>;
  /**
   * 释放某库的跨库连接（PostgreSQL 专用；删库前调用，其余类型空操作）。
   * 侧栏展开过的库会保持一条辅助连接，不释放则 DROP DATABASE 会因「数据库正被访问」失败。
   */
  releaseDbDatabase: (id: string, database: string) => Promise<DbCreateResult>;
  /** 选择 SQLite 数据库文件（文件对话框；取消返回空串） */
  pickSqliteFile: () => Promise<string>;
  mongoWrite: (
    id: string,
    op: MongoWriteOp,
    db: string,
    collection: string,
    payload: MongoWritePayload
  ) => Promise<MongoWriteResult>;
  esWrite: (
    id: string,
    op: 'insert' | 'update' | 'delete' | 'deleteIndex',
    index: string,
    payload: EsWritePayload
  ) => Promise<EsWriteResult>;
  queryDb: (
    id: string,
    sql: string,
    context?: string,
    options?: DbQueryOptions
  ) => Promise<DbQueryResult>;
  /**
   * 中断该连接上正在执行的查询。
   * owner 为发起方标识（与 queryDb 的 options.cancelKey 一致）：
   * 传入则精确取消该视图的查询，省略则回退队首（服务端当前语句）。
   * 不支持中断的类型（见 shared 的 CANCELABLE_DB_KINDS）与「无查询在执行」均返回 ok:false + 原因，不抛异常。
   */
  cancelDbQuery: (id: string, owner?: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 批量导入行数据到表（CSV/Excel 导入向导）。
   * 行数据已在渲染层解析，主进程按 batchSize 分批写入并在一个事务内提交。
   */
  importDbRows: (request: DbImportRequest) => Promise<DbImportResult>;
  testSsh: (config: SshConnectionConfig) => Promise<SshConnectResult>;
  connectSsh: (config: SshConnectionConfig) => Promise<SshConnectResult>;
  isSshConnected: (connId: string) => Promise<boolean>;
  /** 列出主进程已建立的 SSH 连接 id（侧栏状态点多连接同步；挂载时拉取弥补重载丢状态） */
  listSshConnected: () => Promise<string[]>;
  /** 信任某连接上一次被拒绝的主机公钥指纹（指纹变化经人工核对后调用） */
  trustSshHostKey: (connId: string) => Promise<SshConnectResult>;
  /** 清除某主机的公钥指纹记录（服务器重装换密钥后使用） */
  forgetSshHostKey: (host: string, port: number) => Promise<SshConnectResult>;
  /** 列出已记录的主机公钥指纹 */
  listSshKnownHosts: () => Promise<Array<{ id: string; fingerprint: string }>>;
  /** 订阅 SSH 连接池变化（连接建立/断开/服务端掉线 → 状态点实时同步），返回取消订阅函数 */
  onSshConnectedChanged: (listener: (ids: string[]) => void) => () => void;
  disconnectSsh: (connId: string) => Promise<void>;
  startSshShell: (connId: string) => Promise<SshConnectResult>;
  sshShellInput: (connId: string, data: string) => Promise<void>;
  sshShellResize: (connId: string, rows: number, cols: number) => Promise<void>;
  sshExec: (connId: string, command: string) => Promise<SftpResult<string>>;
  getPathForFile: (file: File) => string;
  onSshEvent: (listener: (event: SshEvent) => void) => () => void;
  sftpList: (connId: string, path: string) => Promise<SftpResult<SftpItem[]>>;
  sftpUpload: (connId: string, remoteDir: string) => Promise<SftpResult<SftpUploadResultData>>;
  sftpUploadPaths: (
    connId: string,
    remoteDir: string,
    localPaths: string[]
  ) => Promise<SftpResult<SftpUploadResultData>>;
  sftpDownload: (
    connId: string,
    remotePath: string
  ) => Promise<SftpResult<{ savedTo: string } | null>>;
  sftpDelete: (connId: string, item: SftpItem) => Promise<SftpResult<null>>;
  sftpMkdir: (connId: string, path: string) => Promise<SftpResult<null>>;
  sftpRename: (connId: string, oldPath: string, newPath: string) => Promise<SftpResult<null>>;
  sftpReadText: (connId: string, path: string) => Promise<SftpResult<string>>;
  sftpWriteText: (connId: string, path: string, content: string) => Promise<SftpResult<null>>;
  /** 取消进行中的上传/下载（ssh2 无中止接口，主进程通过关闭 SFTP 通道实现） */
  sftpCancel: (connId: string) => Promise<boolean>;
  /** 启动一条端口转发（本地 -L / 远程 -R / 动态 -D）；bindPort 为 0 时返回系统分配端口 */
  startSshForward: (connId: string, rule: SshForwardRule) => Promise<SshForwardResult>;
  /** 停止端口转发（按规则 id）；不存在时也返回 ok:true（幂等） */
  stopSshForward: (connId: string, ruleId: string) => Promise<{ ok: boolean; error?: string }>;
  /** 列出活跃的端口转发；省略 connId 则返回全部连接上的转发 */
  listSshForwards: (connId?: string) => Promise<SshForwardStatus[]>;
  ensureMqDriver: (kind: MqKind) => Promise<{ ok: boolean; error?: string }>;
  listMqDrivers: () => Promise<Array<{ kind: MqKind; installed: boolean }>>;
  testMq: (config: MqConnectionConfig) => Promise<MqConnectResult>;
  connectMq: (config: MqConnectionConfig) => Promise<MqConnectResult>;
  /** 当前已建立的消息队列连接 id 列表（多连接可同时在线） */
  listMqConnected: () => Promise<string[]>;
  /** 采集 MQ 监控指标（按类型能力降级，取不到的指标在 note 里说明） */
  listMqMetrics: (id: string) => Promise<MqMetricsSnapshot>;
  disconnectMq: (id: string) => Promise<void>;
  listMqDestinations: (id: string) => Promise<{ destinations: MqDestination[]; error?: string }>;
  tailMq: (
    id: string,
    destination: string,
    count: number,
    destType?: 'queue' | 'topic' | 'exchange'
  ) => Promise<MqTailResult>;
  publishMq: (
    id: string,
    destination: string,
    body: string,
    headers?: Record<string, string>,
    key?: string,
    destType?: 'queue' | 'topic' | 'exchange',
    persist?: boolean,
    /** 延迟/定时投递毫秒数（仅 RocketMQ 生效） */
    delayMs?: number
  ) => Promise<MqPublishResult>;
  purgeMq: (id: string, destination: string) => Promise<MqPublishResult>;
  deleteMqMessage: (id: string, destination: string, body: string) => Promise<MqDeleteResult>;
  listMqBindings: (
    id: string,
    exchange: string
  ) => Promise<{ ok: boolean; bindings?: MqBinding[]; error?: string }>;
  bindMqQueue: (
    id: string,
    exchange: string,
    queue: string,
    routingKey: string
  ) => Promise<{ ok: boolean; error?: string }>;
  unbindMqQueue: (
    id: string,
    exchange: string,
    queue: string,
    routingKey: string
  ) => Promise<{ ok: boolean; error?: string }>;
  createMqQueue: (
    id: string,
    name: string,
    opts?: {
      durable?: boolean;
      args?: Record<string, unknown>;
      destType?: 'queue' | 'topic';
      numPartitions?: number;
      replicationFactor?: number;
    }
  ) => Promise<{ ok: boolean; error?: string }>;
  deleteMqQueue: (id: string, name: string) => Promise<{ ok: boolean; error?: string }>;
  createMqExchange: (
    id: string,
    name: string,
    type: MqExchangeType,
    opts?: { durable?: boolean }
  ) => Promise<{ ok: boolean; error?: string }>;
  deleteMqExchange: (id: string, name: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 列出消费组（仅 Kafka 支持；其他类型返回 ok:false + 明确原因）。
   * `truncated` 为 true 表示组数超过上限、只返回了前 N 个——UI 必须提示，不可当作全集。
   */
  listMqConsumerGroups: (
    id: string
  ) => Promise<{ ok: boolean; groups?: MqConsumerGroup[]; truncated?: boolean; error?: string }>;
  /** 查看消费组详情：成员、各分区已提交位点与堆积量（仅 Kafka） */
  describeMqConsumerGroup: (
    id: string,
    groupId: string
  ) => Promise<{ ok: boolean; detail?: MqConsumerGroupDetail; error?: string }>;
  /** 重置消费组位点（仅 Kafka；危险操作，调用方须二次确认） */
  resetMqOffsets: (
    id: string,
    groupId: string,
    topic: string,
    mode: MqOffsetResetMode,
    offset?: number
  ) => Promise<MqResetOffsetsResult>;
  onMqEvent: (listener: (event: MqEvent) => void) => () => void;
  /** 订阅 MQ 连接池变化（负载为当前在线连接 id 列表） */
  onMqConnectedChanged: (listener: (ids: string[]) => void) => () => void;
  ensureK8sDriver: () => Promise<{ ok: boolean; error?: string }>;
  isK8sDriverReady: () => Promise<boolean>;
  listK8sContexts: () => Promise<K8sContext[] | { error: string }>;
  setK8sContext: (name: string) => Promise<{ ok: boolean; error?: string }>;
  getK8sClusterInfo: () => Promise<K8sClusterInfo>;
  listK8sNamespaces: () => Promise<string[]>;
  listK8sPods: (namespace: string) => Promise<K8sPodSummary[]>;
  listK8sDeployments: (namespace: string) => Promise<K8sDeploymentSummary[]>;
  listK8sServices: (namespace: string) => Promise<K8sServiceSummary[]>;
  getK8sPodLogs: (
    namespace: string,
    pod: string,
    tailLines: number
  ) => Promise<{ ok: boolean; logs?: string; error?: string }>;
  deleteK8sPod: (namespace: string, pod: string) => Promise<K8sActionResult>;
  /** 导出全部配置为单个 JSON 文件（保存对话框；凭据按 `enc:` 密文导出，不导出明文） */
  exportAllConfig: (bundle: ConfigExportBundle) => Promise<ConfigExportResult>;
  /** 选择配置文件并返回内容（导入用；格式识别与写入在渲染层完成） */
  pickConfigFile: () => Promise<{ ok: boolean; name?: string; text?: string; error?: string }>;
  /** 检查 DB/MQ 驱动更新（npm 元数据 vs 磁盘版本；registry 为源选择，缺省按设置解析） */
  checkDriverUpdates: (registry?: DriverRegistryPreset) => Promise<DriverUpdateCheckResult>;
  /** 更新单个驱动到范围内最高版本（force 重装；module ∈ db/mq，kind 为对应 DbKind/MqKind） */
  updateDriver: (
    module: DriverModule,
    kind: string,
    registry?: DriverRegistryPreset
  ) => Promise<DriverActionResult>;
}
