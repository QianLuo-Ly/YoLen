/// <reference types="vite/client" />

import type {
  ApiRequestData,
  ApiResponseResult,
  AppChangelogResult,
  AppInfo,
  DbConnectionConfig,
  DbConnectResult,
  DbDdlResult,
  DbFieldsResult,
  DbKind,
  DbListResult,
  DbQueryResult,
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
      sendApiRequest: (request: ApiRequestData) => Promise<ApiResponseResult>;
      connectWebSocket: (url: string) => Promise<void>;
      sendWebSocket: (data: string) => Promise<void>;
      closeWebSocket: () => Promise<void>;
      onWebSocketEvent: (listener: (event: WebSocketEvent) => void) => () => void;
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
      getDbDdl: (
        id: string,
        database: string,
        table: string,
        schema?: string
      ) => Promise<DbDdlResult>;
      encryptSecret: (plain: string) => Promise<string>;
      decryptSecret: (value: string) => Promise<string>;
      connectDb: (config: DbConnectionConfig) => Promise<DbConnectResult>;
      disconnectDb: (id: string) => Promise<void>;
      queryDb: (id: string, sql: string) => Promise<DbQueryResult>;
    };
  }
}

export {};
