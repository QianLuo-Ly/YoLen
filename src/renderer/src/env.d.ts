/// <reference types="vite/client" />

import type {
  ApiFileResult,
  ApiImportResult,
  ApiRequestData,
  ApiRequestItem,
  ApiResponseResult,
  AppChangelogResult,
  AppInfo,
  DbConnectionConfig,
  DbConnectResult,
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
  KeyValuePair,
  MongoWriteOp,
  MongoWritePayload,
  MongoWriteResult,
  MqConnectResult,
  MqConnectionConfig,
  MqDestination,
  MqExchangeType,
  MqKind,
  MqPublishResult,
  MqTailResult,
  MqBinding,
  K8sActionResult,
  K8sClusterInfo,
  K8sContext,
  K8sDeploymentSummary,
  K8sPodSummary,
  K8sServiceSummary,
  SshConnectResult,
  SshConnectionConfig,
  SshEvent,
  SftpItem,
  SftpResult,
  SseEvent,
  TitleBarThemeColors,
  UpdateCheckResult,
  UpdateDownloadProgress,
  UpdateDownloadResult,
  WebSocketEvent
} from '@shared/types';

declare global {
  /** preload 通过 contextBridge 暴露的全局 API（由 src/shared/types 约束） */
  interface Window {
    yolen: {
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
      downloadUpdate: () => Promise<UpdateDownloadResult>;
      installUpdate: () => Promise<UpdateDownloadResult>;
      onUpdateDownloadProgress: (
        listener: (progress: UpdateDownloadProgress) => void
      ) => () => void;
      saveBackground: (dataUrl: string) => Promise<string>;
      removeBackground: () => Promise<void>;
      getBackground: () => Promise<string | null>;
      setTitleBarTheme: (colors: TitleBarThemeColors) => Promise<void>;
      loadStore: (key: string) => Promise<unknown>;
      saveStore: (key: string, value: unknown) => Promise<void>;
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
      getDbDdl: (
        id: string,
        database: string,
        table: string,
        schema?: string
      ) => Promise<DbDdlResult>;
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
      listMqDestinations: (
        id: string
      ) => Promise<{ destinations: MqDestination[]; error?: string }>;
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
    };
  }
}

export {};
