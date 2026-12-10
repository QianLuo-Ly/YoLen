import { ipcRenderer, webUtils } from 'electron';
import {
  IpcChannels,
  type IpcChannelName,
  type ApiCookie,
  type ApiFileResult,
  type ApiImportResult,
  type ApiRequestData,
  type ApiRequestItem,
  type ApiResponseResult,
  type ApiScriptInput,
  type ApiScriptResult,
  type AppChangelogResult,
  type AppInfo,
  type DbConnectionConfig,
  type DbConnectResult,
  type DbCreateResult,
  type DbDdlResult,
  type DbFieldsResult,
  type DbImportRequest,
  type DbImportResult,
  type DbKind,
  type DbListResult,
  type DbQueryOptions,
  type DbQueryResult,
  type DbTableCommentResult,
  type EsWritePayload,
  type EsWriteResult,
  type KeyValuePair,
  type MongoWriteOp,
  type MongoWritePayload,
  type MongoWriteResult,
  type MqBinding,
  type MqConnectResult,
  type MqConnectionConfig,
  type MqConsumerGroup,
  type MqConsumerGroupDetail,
  type MqDeleteResult,
  type MqDestination,
  type MqEvent,
  type MqExchangeType,
  type MqKind,
  type MqMetricsSnapshot,
  type MqOffsetResetMode,
  type MqPublishResult,
  type MqResetOffsetsResult,
  type MqTailResult,
  type ProxyTestInput,
  type ProxyTestResult,
  type K8sActionResult,
  type K8sClusterInfo,
  type K8sContext,
  type K8sDeploymentSummary,
  type K8sPodSummary,
  type K8sServiceSummary,
  type ConfigExportBundle,
  type ConfigExportResult,
  type DriverModule,
  type DriverActionResult,
  type DriverRegistryPreset,
  type DriverUpdateCheckResult,
  type SshConnectResult,
  type SshConnectionConfig,
  type SshEvent,
  type SshForwardResult,
  type SshForwardRule,
  type SshForwardStatus,
  type SftpItem,
  type SftpResult,
  type SftpUploadResultData,
  type SseEvent,
  type TitleBarThemeColors,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type UpdateDownloadResult,
  type WebSocketEvent,
  type YolenApi
} from '@shared/types';
import { decodeIpcErrorMessage } from '@shared/ipcError';
import { messageOf } from '@shared/utils';

/**
 * preload 暴露给渲染进程的 API（window.yolen）。
 * 类型单一来源：shared/types/preload.ts 的 YolenApi，本对象以 satisfies 双向校验
 * （新增方法忘同步 / 声明了未实现方法 / 签名不符均编译报错），渲染层 env.d.ts 直接引用同一类型。
 */

/** Electron 在 invoke 拒绝时包装的前缀：`Error invoking remote method '<通道>': ` */
const INVOKE_ERROR_PREFIX = /^Error invoking remote method '[^']*':\s*/;
/** 主进程 handler 抛出的 Error 还会再带一层 `Error: ` */
const ERROR_PREFIX = /^Error:\s*/;

/**
 * 剥离 Electron 的 IPC 包装前缀，并解码错误码信封（@shared/ipcError）。
 * 渲染层大量位置直接把错误文案弹给用户（`String(e)` / `messageOf(e)`），若原样透传，
 * 界面上会出现「Error invoking remote method 'db:test-connection': Error: 连接被拒绝…」
 * 这类噪音 —— 用户看不懂，也不是我们的文案。在唯一的桥接层收口，业务文案原样上屏。
 * 主进程打了码的错误（IpcError）在此还原为 `e.code`，未打码的原样透传（code 为 undefined）。
 */
function cleanIpcError(error: unknown): Error {
  const raw = messageOf(error);
  const message = raw.replace(INVOKE_ERROR_PREFIX, '').replace(ERROR_PREFIX, '').trim();
  const decoded = decodeIpcErrorMessage(message);
  const cleaned = new Error(decoded ? decoded.message : message || '操作失败');
  if (decoded) (cleaned as Error & { code?: string }).code = decoded.code;
  // 保留原始堆栈（排查用），只替换对外文案
  if (error instanceof Error && error.stack) cleaned.stack = error.stack;
  return cleaned;
}

/** 统一 IPC 调用入口：所有通道经此调用，保证错误文案一致（新增方法请用 invoke 而非 ipcRenderer.invoke） */
function invoke<T>(channel: IpcChannelName, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args).catch((error: unknown): never => {
    throw cleanIpcError(error);
  });
}

export const api = {
  platform: process.platform,
  arch: process.arch,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  },
  /** 获取应用信息（版本等，来自主进程） */
  getAppInfo: (): Promise<AppInfo> => invoke(IpcChannels.APP_GET_INFO),
  /** 获取更新日志（CHANGELOG.md 内容） */
  getChangelog: (): Promise<AppChangelogResult> => invoke(IpcChannels.APP_GET_CHANGELOG),
  /** 检查更新（Gitee version.json 比对版本号；失败返回 ok=false，不抛异常） */
  checkUpdate: (): Promise<UpdateCheckResult> => invoke(IpcChannels.APP_CHECK_UPDATE),
  /** 打开更新下载页（系统默认浏览器，主进程校验 http/https） */
  openUpdatePage: (url: string): Promise<void> => invoke(IpcChannels.APP_OPEN_UPDATE_PAGE, url),
  /** 内置下载新版本完整安装包（下载完成后主进程自动静默安装并重启） */
  downloadUpdate: (): Promise<UpdateDownloadResult> => invoke(IpcChannels.APP_DOWNLOAD_UPDATE),
  /** 订阅更新下载/安装进度，返回取消订阅函数 */
  onUpdateDownloadProgress: (
    listener: (progress: UpdateDownloadProgress) => void
  ): (() => void) => {
    const handler = (_event: unknown, payload: UpdateDownloadProgress) => listener(payload);
    ipcRenderer.on(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, handler);
    return () => ipcRenderer.removeListener(IpcChannels.UPDATE_DOWNLOAD_PROGRESS, handler);
  },
  /** 保存内容区背景图片（dataURL → userData 文件），返回可加载的协议 URL */
  saveBackground: (dataUrl: string): Promise<string> => invoke(IpcChannels.BG_SAVE, dataUrl),
  /** 移除内容区背景图片 */
  removeBackground: (): Promise<void> => invoke(IpcChannels.BG_REMOVE),
  /** 读取当前背景图片 URL（yolen-bg://bg，无则 null） */
  getBackground: (): Promise<string | null> => invoke(IpcChannels.BG_GET),
  /** 更新 Windows 系统窗口按钮 overlay 配色（跟随主题切换） */
  setTitleBarTheme: (colors: TitleBarThemeColors): Promise<void> =>
    invoke(IpcChannels.WINDOW_SET_TITLEBAR_THEME, colors),
  /** 读取主进程键值存储（userData 文件，跨 origin 持久，localStorage 双写备份） */
  loadStore: (key: string): Promise<unknown> => invoke(IpcChannels.STORE_LOAD, key),
  /** 批量读取主进程键值存储（启动同步多键时省去逐键 IPC 往返） */
  loadStoreMany: (keys: string[]): Promise<Record<string, unknown>> =>
    invoke(IpcChannels.STORE_LOAD_MANY, keys),
  /** 按前缀读取动态键（`ssh.forwards.<connId>` 等启动恢复；键名不可先验枚举） */
  loadStorePrefix: (prefix: string): Promise<Record<string, unknown>> =>
    invoke(IpcChannels.STORE_LOAD_PREFIX, prefix),
  /** 写入主进程键值存储（userData 文件，跨 origin 持久） */
  saveStore: (key: string, value: unknown): Promise<void> =>
    invoke(IpcChannels.STORE_SAVE, key, value),
  /** 测试代理配置连通性（走与真实请求相同的出网路径；入参为待测配置，不读取也不改动存储） */
  testProxy: (input: ProxyTestInput): Promise<ProxyTestResult> =>
    invoke(IpcChannels.PROXY_TEST, input),
  /** 发送 HTTP 请求（主进程执行，规避 CORS） */
  sendApiRequest: (request: ApiRequestData): Promise<ApiResponseResult> =>
    invoke(IpcChannels.API_SEND_REQUEST, request),
  /** 导出请求到 JSON 文件（保存对话框） */
  exportApiRequest: (data: ApiRequestItem): Promise<ApiFileResult> =>
    invoke(IpcChannels.API_EXPORT_REQUEST, data),
  /** 从 JSON 文件导入请求（打开对话框） */
  importApiRequest: (): Promise<ApiImportResult> => invoke(IpcChannels.API_IMPORT_REQUEST),
  /** 列出 Cookie jar（主进程维护，值已脱敏） */
  listApiCookies: (): Promise<{ ok: boolean; cookies: ApiCookie[]; error?: string }> =>
    invoke(IpcChannels.API_LIST_COOKIES),
  /** 清空 Cookie jar（传 domain 只清该域名） */
  clearApiCookies: (domain?: string): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.API_CLEAR_COOKIES, domain),
  /** 执行前置/后置脚本（主进程 node:vm 沙箱，带超时） */
  runApiScript: (input: ApiScriptInput): Promise<ApiScriptResult> =>
    invoke(IpcChannels.API_RUN_SCRIPT, input),
  /** 选择文本文件并返回内容（OpenAPI 导入；解析在渲染层完成） */
  pickApiTextFile: (): Promise<{ ok: boolean; name?: string; text?: string; error?: string }> =>
    invoke(IpcChannels.API_PICK_TEXT_FILE),
  /** 建立 WebSocket 连接（connectionId 供多面板独立连接） */
  connectWebSocket: (url: string, connectionId: string): Promise<void> =>
    invoke(IpcChannels.WS_CONNECT, url, connectionId),
  /** 通过已建立的 WebSocket 发送消息 */
  sendWebSocket: (connectionId: string, data: string): Promise<void> =>
    invoke(IpcChannels.WS_SEND, connectionId, data),
  /** 关闭 WebSocket 连接 */
  closeWebSocket: (connectionId: string): Promise<void> =>
    invoke(IpcChannels.WS_CLOSE, connectionId),
  /** 订阅 WebSocket 事件推送（按 connectionId 区分面板），返回取消订阅函数 */
  onWebSocketEvent: (listener: (event: WebSocketEvent) => void): (() => void) => {
    const handler = (_event: unknown, payload: WebSocketEvent) => listener(payload);
    ipcRenderer.on(IpcChannels.WS_EVENT, handler);
    return () => ipcRenderer.removeListener(IpcChannels.WS_EVENT, handler);
  },
  /** 建立 SSE 连接（主进程 fetch 流式转发，规避 CORS；connectionId 供多面板区分） */
  connectSse: (
    url: string,
    headers: KeyValuePair[],
    connectionId: string
  ): Promise<{ ok: boolean }> => invoke(IpcChannels.SSE_CONNECT, url, headers, connectionId),
  /** 关闭 SSE 连接 */
  closeSse: (connectionId: string): Promise<void> => invoke(IpcChannels.SSE_CLOSE, connectionId),
  /** 订阅 SSE 事件推送（按 connectionId 区分面板），返回取消订阅函数 */
  onSseEvent: (listener: (event: SseEvent) => void): (() => void) => {
    const handler = (_event: unknown, payload: SseEvent) => listener(payload);
    ipcRenderer.on(IpcChannels.SSE_EVENT, handler);
    return () => ipcRenderer.removeListener(IpcChannels.SSE_EVENT, handler);
  },
  /** 测试数据库连接 */
  testDb: (config: DbConnectionConfig): Promise<DbConnectResult> =>
    invoke(IpcChannels.DB_TEST, config),
  /** 下载数据库驱动（用户点击触发；从官方 npm registry 下载） */
  ensureDbDriver: (kind: DbKind): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.DB_ENSURE_DRIVER, kind),
  /** 列出已安装的数据库驱动 */
  listDbDrivers: (): Promise<DbKind[]> => invoke(IpcChannels.DB_LIST_DRIVERS),
  /** 列出主进程已建立的数据库连接 id（侧栏状态点同步；挂载时拉取弥补重载丢状态） */
  listDbConnected: (): Promise<string[]> => invoke(IpcChannels.DB_LIST_CONNECTED),
  /** 订阅数据库连接池变化（连接建立/断开/服务端掉线 → 状态点实时同步），返回取消订阅函数 */
  onDbConnectedChanged: (listener: (ids: string[]) => void): (() => void) => {
    const handler = (_event: unknown, ids: string[]) => listener(ids);
    ipcRenderer.on(IpcChannels.DB_CONNECTED_CHANGED, handler);
    return () => ipcRenderer.removeListener(IpcChannels.DB_CONNECTED_CHANGED, handler);
  },
  /** 列出连接下的数据库 */
  listDbDatabases: (id: string): Promise<DbListResult> => invoke(IpcChannels.DB_LIST_DATABASES, id),
  /** 列出数据库下的表 */
  listDbTables: (id: string, database: string): Promise<DbListResult> =>
    invoke(IpcChannels.DB_LIST_TABLES, id, database),
  /** 列出数据库下的 schema（PostgreSQL / SQL Server；无 schema 概念的类型返回空） */
  listDbSchemas: (id: string, database: string): Promise<DbListResult> =>
    invoke(IpcChannels.DB_LIST_SCHEMAS, id, database),
  /** 列出表的字段（名称 / 类型 / 注释）；schema 仅 PostgreSQL 使用 */
  listDbFields: (
    id: string,
    database: string,
    table: string,
    schema?: string
  ): Promise<DbFieldsResult> => invoke(IpcChannels.DB_LIST_FIELDS, id, database, table, schema),
  /** 获取表注释（标签栏在表名旁展示）；schema 仅 PostgreSQL 使用 */
  getDbTableComment: (
    id: string,
    database: string,
    table: string,
    schema?: string
  ): Promise<DbTableCommentResult> =>
    invoke(IpcChannels.DB_GET_TABLE_COMMENT, id, database, table, schema),
  /** 获取表 DDL（建表语句）；schema 仅 PostgreSQL 使用 */
  getDbDdl: (id: string, database: string, table: string, schema?: string): Promise<DbDdlResult> =>
    invoke(IpcChannels.DB_GET_DDL, id, database, table, schema),
  /** 加密敏感字符串（safeStorage；通用安全通道，连接密码等） */
  encryptSecret: (plain: string): Promise<string> =>
    invoke(IpcChannels.SECURITY_ENCRYPT_SECRET, plain),
  /** 解密敏感字符串（key 为存储用途白名单，防越权还原连接密码） */
  decryptSecret: (key: string, value: string): Promise<string> =>
    invoke(IpcChannels.SECURITY_DECRYPT_SECRET, key, value),
  /** 查询系统安全存储（safeStorage）是否可用（不可用时凭据将以明文保存） */
  isEncryptionAvailable: (): Promise<boolean> => invoke(IpcChannels.SECURITY_ENCRYPTION_AVAILABLE),
  /** 建立数据库连接（连接常驻主进程） */
  connectDb: (config: DbConnectionConfig): Promise<DbConnectResult> =>
    invoke(IpcChannels.DB_CONNECT, config),
  /** 查询连接是否已建立（切换表标签时避免重复自动连接） */
  isDbConnected: (id: string): Promise<boolean> => invoke(IpcChannels.DB_IS_CONNECTED, id),
  /** 断开数据库连接 */
  disconnectDb: (id: string): Promise<void> => invoke(IpcChannels.DB_DISCONNECT, id),
  /** 新建数据库（MySQL/PG 建库、MongoDB 建集合隐式建库、ES 建索引） */
  createDb: (id: string, name: string): Promise<DbCreateResult> =>
    invoke(IpcChannels.DB_CREATE_DATABASE, id, name),
  /** 释放某库的跨库连接（PostgreSQL 删库前调用；其余类型空操作） */
  releaseDbDatabase: (id: string, database: string): Promise<DbCreateResult> =>
    invoke(IpcChannels.DB_RELEASE_DATABASE, id, database),
  /** 选择 SQLite 数据库文件（文件对话框；取消返回空串） */
  pickSqliteFile: (): Promise<string> => invoke(IpcChannels.DB_PICK_SQLITE_FILE),
  /** MongoDB 文档写操作（insert / update / delete） */
  mongoWrite: (
    id: string,
    op: MongoWriteOp,
    db: string,
    collection: string,
    payload: MongoWritePayload
  ): Promise<MongoWriteResult> =>
    invoke(IpcChannels.DB_MONGO_WRITE, id, op, db, collection, payload),
  /** Elasticsearch 文档写操作（index / update / delete / deleteIndex） */
  esWrite: (
    id: string,
    op: 'insert' | 'update' | 'delete' | 'deleteIndex',
    index: string,
    payload: EsWritePayload
  ): Promise<EsWriteResult> => invoke(IpcChannels.DB_ES_WRITE, id, op, index, payload),
  /** 在已连接的数据库上执行 SQL；context 供非关系型使用（mongodb=db|collection，es=index）；options 供分页 */
  queryDb: (
    id: string,
    sql: string,
    context?: string,
    options?: DbQueryOptions
  ): Promise<DbQueryResult> => invoke(IpcChannels.DB_QUERY, id, sql, context, options),
  cancelDbQuery: (id: string, owner?: string): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.DB_CANCEL_QUERY, id, owner),
  /** 批量导入行数据到表（主进程分批写入 + 事务） */
  importDbRows: (request: DbImportRequest): Promise<DbImportResult> =>
    invoke(IpcChannels.DB_IMPORT_ROWS, request),
  /** 测试 SSH 连接 */
  testSsh: (config: SshConnectionConfig): Promise<SshConnectResult> =>
    invoke(IpcChannels.SSH_TEST, config),
  /** 建立 SSH 连接（连接常驻主进程） */
  connectSsh: (config: SshConnectionConfig): Promise<SshConnectResult> =>
    invoke(IpcChannels.SSH_CONNECT, config),
  /** 查询 SSH 连接是否已建立 */
  isSshConnected: (connId: string): Promise<boolean> =>
    invoke(IpcChannels.SSH_IS_CONNECTED, connId),
  /** 列出主进程已建立的 SSH 连接 id（侧栏状态点多连接同步；挂载时拉取弥补重载丢状态） */
  listSshConnected: (): Promise<string[]> => invoke(IpcChannels.SSH_LIST_CONNECTED),
  /** 信任某连接上一次被拒绝的主机公钥指纹（指纹变化经人工核对后调用） */
  trustSshHostKey: (connId: string): Promise<SshConnectResult> =>
    invoke(IpcChannels.SSH_TRUST_HOST_KEY, connId),
  /** 清除某主机的公钥指纹记录（服务器重装换密钥后使用） */
  forgetSshHostKey: (host: string, port: number): Promise<SshConnectResult> =>
    invoke(IpcChannels.SSH_FORGET_HOST_KEY, host, port),
  /** 列出已记录的主机公钥指纹 */
  listSshKnownHosts: (): Promise<Array<{ id: string; fingerprint: string }>> =>
    invoke(IpcChannels.SSH_LIST_KNOWN_HOSTS),
  /** 订阅 SSH 连接池变化（连接建立/断开/服务端掉线 → 状态点实时同步），返回取消订阅函数 */
  onSshConnectedChanged: (listener: (ids: string[]) => void): (() => void) => {
    const handler = (_event: unknown, ids: string[]) => listener(ids);
    ipcRenderer.on(IpcChannels.SSH_CONNECTED_CHANGED, handler);
    return () => ipcRenderer.removeListener(IpcChannels.SSH_CONNECTED_CHANGED, handler);
  },
  /** 断开 SSH 连接 */
  disconnectSsh: (connId: string): Promise<void> => invoke(IpcChannels.SSH_DISCONNECT, connId),
  /** 启动 SSH 交互 shell 会话 */
  startSshShell: (connId: string): Promise<SshConnectResult> =>
    invoke(IpcChannels.SSH_SHELL_START, connId),
  /** 写入 shell 输入（stdin） */
  sshShellInput: (connId: string, data: string): Promise<void> =>
    invoke(IpcChannels.SSH_SHELL_INPUT, connId, data),
  /** 调整 shell 终端尺寸 */
  sshShellResize: (connId: string, rows: number, cols: number): Promise<void> =>
    invoke(IpcChannels.SSH_SHELL_RESIZE, connId, rows, cols),
  /** 在已建立的 SSH 连接上执行单条命令并返回 stdout（监控面板用） */
  sshExec: (connId: string, command: string): Promise<SftpResult<string>> =>
    invoke(IpcChannels.SSH_EXEC, connId, command),
  /** 拖拽上传：将渲染层 File 对象解析为本地绝对路径（sandbox 渲染层只有 webUtils 能取到） */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  /** 订阅 SSH 会话事件推送，返回取消订阅函数 */
  onSshEvent: (listener: (event: SshEvent) => void): (() => void) => {
    const handler = (_event: unknown, payload: SshEvent) => listener(payload);
    ipcRenderer.on(IpcChannels.SSH_EVENT, handler);
    return () => ipcRenderer.removeListener(IpcChannels.SSH_EVENT, handler);
  },
  /** SFTP 列出远程目录 */
  sftpList: (connId: string, path: string): Promise<SftpResult<SftpItem[]>> =>
    invoke(IpcChannels.SFTP_LIST, connId, path),
  /** SFTP 上传本地文件到远程（主进程弹选择框；逐文件容错，failed 为失败清单） */
  sftpUpload: (connId: string, remoteDir: string): Promise<SftpResult<SftpUploadResultData>> =>
    invoke(IpcChannels.SFTP_UPLOAD, connId, remoteDir),
  /** SFTP 按本地路径直传列表（拖拽上传，不弹选择框） */
  sftpUploadPaths: (
    connId: string,
    remoteDir: string,
    localPaths: string[]
  ): Promise<SftpResult<SftpUploadResultData>> =>
    invoke(IpcChannels.SFTP_UPLOAD_PATHS, connId, remoteDir, localPaths),
  /** SFTP 下载远程文件到本地（主进程弹保存框） */
  sftpDownload: (
    connId: string,
    remotePath: string
  ): Promise<SftpResult<{ savedTo: string } | null>> =>
    invoke(IpcChannels.SFTP_DOWNLOAD, connId, remotePath),
  /** SFTP 删除远程文件/空目录 */
  sftpDelete: (connId: string, item: SftpItem): Promise<SftpResult<null>> =>
    invoke(IpcChannels.SFTP_DELETE, connId, item),
  /** SFTP 新建远程目录 */
  sftpMkdir: (connId: string, path: string): Promise<SftpResult<null>> =>
    invoke(IpcChannels.SFTP_MKDIR, connId, path),
  /** SFTP 重命名远程文件/目录 */
  sftpRename: (connId: string, oldPath: string, newPath: string): Promise<SftpResult<null>> =>
    invoke(IpcChannels.SFTP_RENAME, connId, oldPath, newPath),
  /** SFTP 读取远程文本文件内容 */
  sftpReadText: (connId: string, path: string): Promise<SftpResult<string>> =>
    invoke(IpcChannels.SFTP_READ_TEXT, connId, path),
  /** SFTP 保存文本内容到远程文件 */
  sftpWriteText: (connId: string, path: string, content: string): Promise<SftpResult<null>> =>
    invoke(IpcChannels.SFTP_WRITE_TEXT, connId, path, content),
  /** 取消进行中的上传/下载（返回是否有可取消的传输） */
  sftpCancel: (connId: string): Promise<boolean> => invoke(IpcChannels.SFTP_CANCEL, connId),
  /** 启动端口转发（bindPort=0 时返回系统分配端口） */
  startSshForward: (connId: string, rule: SshForwardRule): Promise<SshForwardResult> =>
    invoke(IpcChannels.SSH_FORWARD_START, connId, rule),
  /** 停止端口转发（幂等：规则不存在也返回 ok） */
  stopSshForward: (connId: string, ruleId: string): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.SSH_FORWARD_STOP, connId, ruleId),
  /** 列出活跃的端口转发（省略 connId 返回全部） */
  listSshForwards: (connId?: string): Promise<SshForwardStatus[]> =>
    invoke(IpcChannels.SSH_FORWARD_LIST, connId),
  /** 下载消息队列驱动（用户点击触发；从官方 npm registry 下载） */
  ensureMqDriver: (kind: MqKind): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_ENSURE_DRIVER, kind),
  /** 列出已安装的消息队列驱动 */
  listMqDrivers: (): Promise<Array<{ kind: MqKind; installed: boolean }>> =>
    invoke(IpcChannels.MQ_LIST_DRIVERS),
  /** 测试消息队列连接 */
  testMq: (config: MqConnectionConfig): Promise<MqConnectResult> =>
    invoke(IpcChannels.MQ_TEST, config),
  /** 建立消息队列连接（连接常驻主进程） */
  connectMq: (config: MqConnectionConfig): Promise<MqConnectResult> =>
    invoke(IpcChannels.MQ_CONNECT, config),
  /** 查询消息队列连接是否已建立 */
  /** 当前已建立的消息队列连接 id 列表（多连接可同时在线） */
  listMqConnected: (): Promise<string[]> => invoke(IpcChannels.MQ_LIST_CONNECTED),
  /** 采集 MQ 监控指标（按类型能力降级） */
  listMqMetrics: (id: string): Promise<MqMetricsSnapshot> => invoke(IpcChannels.MQ_METRICS, id),
  /** 断开消息队列连接 */
  disconnectMq: (id: string): Promise<void> => invoke(IpcChannels.MQ_DISCONNECT, id),
  /** 列出连接下的队列/主题/交换机 */
  listMqDestinations: (id: string): Promise<{ destinations: MqDestination[]; error?: string }> =>
    invoke(IpcChannels.MQ_LIST_DESTINATIONS, id),
  /** 拉取最近 N 条消息（destType 用于 ActiveMQ 区分 topic/MULTICAST 与队列） */
  tailMq: (
    id: string,
    destination: string,
    count: number,
    destType?: 'queue' | 'topic' | 'exchange'
  ): Promise<MqTailResult> => invoke(IpcChannels.MQ_TAIL, id, destination, count, destType),
  /** 发送消息（destType 用于 RabbitMQ 区分交换机/队列、ActiveMQ 区分 topic/队列；persist 持久化消息，仅 RabbitMQ 生效） */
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
  ): Promise<MqPublishResult> =>
    invoke(IpcChannels.MQ_PUBLISH, id, destination, body, headers, key, destType, persist, delayMs),
  /** 清空队列消息（purge；仅 RabbitMQ 支持） */
  purgeMq: (id: string, destination: string): Promise<MqPublishResult> =>
    invoke(IpcChannels.MQ_PURGE, id, destination),
  /** 删除单条消息（内容匹配；仅 RabbitMQ 支持） */
  deleteMqMessage: (id: string, destination: string, body: string): Promise<MqDeleteResult> =>
    invoke(IpcChannels.MQ_DELETE_MESSAGE, id, destination, body),
  /** 列出交换机绑定（仅 RabbitMQ 支持） */
  listMqBindings: (
    id: string,
    exchange: string
  ): Promise<{ ok: boolean; bindings?: MqBinding[]; error?: string }> =>
    invoke(IpcChannels.MQ_LIST_BINDINGS, id, exchange),
  /** 绑定队列到交换机（仅 RabbitMQ 支持） */
  bindMqQueue: (
    id: string,
    exchange: string,
    queue: string,
    routingKey: string
  ): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_BIND_QUEUE, id, exchange, queue, routingKey),
  /** 解除队列与交换机的绑定（仅 RabbitMQ 支持） */
  unbindMqQueue: (
    id: string,
    exchange: string,
    queue: string,
    routingKey: string
  ): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_UNBIND_QUEUE, id, exchange, queue, routingKey),
  /** 创建队列/主题（RabbitMQ / ActiveMQ / Kafka；args 为扩展参数如 x-message-ttl / x-dead-letter-*；Kafka 用 numPartitions/replicationFactor） */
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
  ): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_CREATE_QUEUE, id, name, opts),
  /** 删除队列/主题（RabbitMQ / ActiveMQ / Kafka 支持） */
  deleteMqQueue: (id: string, name: string): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_DELETE_QUEUE, id, name),
  /** 创建交换机（仅 RabbitMQ 支持；type 为 direct/fanout/topic/headers） */
  createMqExchange: (
    id: string,
    name: string,
    type: MqExchangeType,
    opts?: { durable?: boolean }
  ): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_CREATE_EXCHANGE, id, name, type, opts),
  /** 删除交换机（仅 RabbitMQ 支持） */
  deleteMqExchange: (id: string, name: string): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_DELETE_EXCHANGE, id, name),
  /** 列出消费组（仅 Kafka） */
  listMqConsumerGroups: (
    id: string
  ): Promise<{ ok: boolean; groups?: MqConsumerGroup[]; truncated?: boolean; error?: string }> =>
    invoke(IpcChannels.MQ_LIST_CONSUMER_GROUPS, id),
  /** 查看消费组详情（成员 / 分区位点 / 堆积） */
  describeMqConsumerGroup: (
    id: string,
    groupId: string
  ): Promise<{ ok: boolean; detail?: MqConsumerGroupDetail; error?: string }> =>
    invoke(IpcChannels.MQ_DESCRIBE_CONSUMER_GROUP, id, groupId),
  /** 重置消费组位点（危险操作） */
  resetMqOffsets: (
    id: string,
    groupId: string,
    topic: string,
    mode: MqOffsetResetMode,
    offset?: number
  ): Promise<MqResetOffsetsResult> =>
    invoke(IpcChannels.MQ_RESET_OFFSETS, id, groupId, topic, mode, offset),
  /** 订阅 MQ 事件推送（连接被服务端断开等，按 connectionId 区分），返回取消订阅函数 */
  onMqEvent: (listener: (event: MqEvent) => void): (() => void) => {
    const handler = (_event: unknown, payload: MqEvent) => listener(payload);
    ipcRenderer.on(IpcChannels.MQ_EVENT, handler);
    return () => ipcRenderer.removeListener(IpcChannels.MQ_EVENT, handler);
  },
  /** 订阅 MQ 连接池变化（连接建立/断开/服务端掉线 → 状态点实时同步），返回取消订阅函数 */
  onMqConnectedChanged: (listener: (ids: string[]) => void): (() => void) => {
    const handler = (_event: unknown, ids: string[]) => listener(ids);
    ipcRenderer.on(IpcChannels.MQ_CONNECTED_CHANGED, handler);
    return () => ipcRenderer.removeListener(IpcChannels.MQ_CONNECTED_CHANGED, handler);
  },
  /** 下载 Kubernetes 驱动（用户点击触发；从官方 npm registry 下载） */
  ensureK8sDriver: (): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.K8S_ENSURE_DRIVER),
  /** 检查 Kubernetes 驱动是否已安装 */
  isK8sDriverReady: (): Promise<boolean> => invoke(IpcChannels.K8S_DRIVER_READY),
  /** 读取 kubeconfig 上下文列表 */
  listK8sContexts: (): Promise<K8sContext[] | { error: string }> =>
    invoke(IpcChannels.K8S_LIST_CONTEXTS),
  /** 切换当前上下文 */
  setK8sContext: (name: string): Promise<{ ok: boolean; error?: string }> =>
    invoke(IpcChannels.K8S_SET_CONTEXT, name),
  /** 获取集群信息 */
  getK8sClusterInfo: (): Promise<K8sClusterInfo> => invoke(IpcChannels.K8S_CLUSTER_INFO),
  /** 列出命名空间 */
  listK8sNamespaces: (): Promise<string[]> => invoke(IpcChannels.K8S_LIST_NAMESPACES),
  /** 列出 Pod */
  listK8sPods: (namespace: string): Promise<K8sPodSummary[]> =>
    invoke(IpcChannels.K8S_LIST_PODS, namespace),
  /** 列出 Deployment */
  listK8sDeployments: (namespace: string): Promise<K8sDeploymentSummary[]> =>
    invoke(IpcChannels.K8S_LIST_DEPLOYMENTS, namespace),
  /** 列出 Service */
  listK8sServices: (namespace: string): Promise<K8sServiceSummary[]> =>
    invoke(IpcChannels.K8S_LIST_SERVICES, namespace),
  /** 读取 Pod 日志 */
  getK8sPodLogs: (
    namespace: string,
    pod: string,
    tailLines: number
  ): Promise<{ ok: boolean; logs?: string; error?: string }> =>
    invoke(IpcChannels.K8S_POD_LOGS, namespace, pod, tailLines),
  /** 删除 Pod */
  deleteK8sPod: (namespace: string, pod: string): Promise<K8sActionResult> =>
    invoke(IpcChannels.K8S_DELETE_POD, namespace, pod),
  /** 导出全部配置为单个 JSON 文件（凭据按密文导出） */
  exportAllConfig: (bundle: ConfigExportBundle): Promise<ConfigExportResult> =>
    invoke(IpcChannels.CONFIG_EXPORT_ALL, bundle),
  /** 选择配置文件并返回内容（导入；格式识别与写入在渲染层） */
  pickConfigFile: (): Promise<{ ok: boolean; name?: string; text?: string; error?: string }> =>
    invoke(IpcChannels.CONFIG_IMPORT_FILE),
  /** 检查 DB/MQ 驱动更新（设置页驱动管理；单驱动失败在其自身 error 字段） */
  checkDriverUpdates: (registry?: DriverRegistryPreset): Promise<DriverUpdateCheckResult> =>
    invoke(IpcChannels.DRIVER_CHECK_UPDATES, registry),
  /** 更新单个驱动到范围内最高版本（force 重装，成功后主进程清驱动模块缓存） */
  updateDriver: (
    module: DriverModule,
    kind: string,
    registry?: DriverRegistryPreset
  ): Promise<DriverActionResult> => invoke(IpcChannels.DRIVER_UPDATE, module, kind, registry)
} as const satisfies YolenApi;
