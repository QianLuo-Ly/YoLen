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
  EsWriteResult,
  KeyValuePair,
  MongoWriteOp,
  MongoWriteResult,
  SshConnectResult,
  SshConnectionConfig,
  SshEvent,
  SftpItem,
  SftpResult,
  SseEvent,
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
      listDbDatabases: (id: string) => Promise<DbListResult>;
      listDbTables: (id: string, database: string) => Promise<DbListResult>;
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
      decryptSecret: (value: string) => Promise<string>;
      connectDb: (config: DbConnectionConfig) => Promise<DbConnectResult>;
      isDbConnected: (id: string) => Promise<boolean>;
      disconnectDb: (id: string) => Promise<void>;
      createDb: (id: string, name: string) => Promise<DbCreateResult>;
      mongoWrite: (
        id: string,
        op: MongoWriteOp,
        db: string,
        collection: string,
        payload: unknown
      ) => Promise<MongoWriteResult>;
      esWrite: (
        id: string,
        op: 'insert' | 'update' | 'delete' | 'deleteIndex',
        index: string,
        payload: unknown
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
      onSshEvent: (listener: (event: SshEvent) => void) => () => void;
      sftpList: (connId: string, path: string) => Promise<SftpResult<SftpItem[]>>;
      sftpUpload: (connId: string, remoteDir: string) => Promise<SftpResult<{ uploaded: number }>>;
      sftpDownload: (
        connId: string,
        remotePath: string
      ) => Promise<SftpResult<{ savedTo: string } | null>>;
      sftpDelete: (connId: string, item: SftpItem) => Promise<SftpResult<null>>;
      sftpMkdir: (connId: string, path: string) => Promise<SftpResult<null>>;
    };
  }
}

export {};
