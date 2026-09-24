import type {
  AppChangelogResult,
  AppInfo,
  ProxyTestInput,
  ProxyTestResult,
  UpdateDownloadProgress,
  UpdateDownloadResult,
  UpdateCheckResult
} from './ipc';
import type { TitleBarThemeColors } from './theme';
import type {
  ApiFileResult,
  ApiImportResult,
  ApiRequestData,
  ApiRequestItem,
  ApiResponseResult,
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
  SshEvent
} from './terminal';
import type {
  MqBinding,
  MqConnectResult,
  MqConnectionConfig,
  MqDeleteResult,
  MqDestination,
  MqEvent,
  MqExchangeType,
  MqKind,
  MqPublishResult,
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
  /** 内置下载新版本完整安装包（进度经 onUpdateDownloadProgress 推送） */
  downloadUpdate: () => Promise<UpdateDownloadResult>;
  /** 安装更新：运行已下载的完整安装包并退出应用（安装器装完自动运行新版） */
  installUpdate: () => Promise<UpdateDownloadResult>;
  onUpdateDownloadProgress: (listener: (progress: UpdateDownloadProgress) => void) => () => void;
  saveBackground: (dataUrl: string) => Promise<string>;
  removeBackground: () => Promise<void>;
  getBackground: () => Promise<string | null>;
  setTitleBarTheme: (colors: TitleBarThemeColors) => Promise<void>;
  loadStore: (key: string) => Promise<unknown>;
  /** 批量读取主进程键值存储（键不存在时结果中无该键） */
  loadStoreMany: (keys: string[]) => Promise<Record<string, unknown>>;
  saveStore: (key: string, value: unknown) => Promise<void>;
  /** 测试代理配置连通性（走与真实请求相同的出网路径；入参为待测配置，不读取也不改动存储） */
  testProxy: (input: ProxyTestInput) => Promise<ProxyTestResult>;
  sendApiRequest: (request: ApiRequestData) => Promise<ApiResponseResult>;
  exportApiRequest: (data: ApiRequestItem) => Promise<ApiFileResult>;
  importApiRequest: () => Promise<ApiImportResult>;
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
  sftpUpload: (connId: string, remoteDir: string) => Promise<SftpResult<{ uploaded: number }>>;
  sftpUploadPaths: (
    connId: string,
    remoteDir: string,
    localPaths: string[]
  ) => Promise<SftpResult<{ uploaded: number }>>;
  sftpDownload: (
    connId: string,
    remotePath: string
  ) => Promise<SftpResult<{ savedTo: string } | null>>;
  sftpDelete: (connId: string, item: SftpItem) => Promise<SftpResult<null>>;
  sftpMkdir: (connId: string, path: string) => Promise<SftpResult<null>>;
  sftpRename: (connId: string, oldPath: string, newPath: string) => Promise<SftpResult<null>>;
  sftpReadText: (connId: string, path: string) => Promise<SftpResult<string>>;
  sftpWriteText: (connId: string, path: string, content: string) => Promise<SftpResult<null>>;
  ensureMqDriver: (kind: MqKind) => Promise<{ ok: boolean; error?: string }>;
  listMqDrivers: () => Promise<Array<{ kind: MqKind; installed: boolean }>>;
  testMq: (config: MqConnectionConfig) => Promise<MqConnectResult>;
  connectMq: (config: MqConnectionConfig) => Promise<MqConnectResult>;
  isMqConnected: (id: string) => Promise<boolean>;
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
    persist?: boolean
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
  onMqEvent: (listener: (event: MqEvent) => void) => () => void;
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
}
