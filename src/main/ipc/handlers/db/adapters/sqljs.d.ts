/**
 * sql.js（SQLite WASM 驱动）环境类型声明。
 * 官方包无内置类型、@types/sql.js 未安装；本声明仅供测试使用（adapters/sqliteEngine.test.ts），
 * 只覆盖测试用到的 API 最小面。放置为独立 .d.ts（非 .ts 内 declare module），
 * 避免「对未类型化模块做模块增强」的 TS2665。
 */
declare module 'sql.js' {
  export interface SqlJsStatement {
    bind(params: unknown[]): void;
    step(): boolean;
    getAsObject(): Record<string, unknown>;
    free(): void;
  }

  export interface SqlJsDatabase {
    exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
    prepare(sql: string): SqlJsStatement;
    run(sql: string, params?: unknown[]): void;
    /** 最近一次 INSERT/UPDATE/DELETE 影响的行数（db.run 本身不返回该信息） */
    getRowsModified(): number;
    close(): void;
  }

  export interface SqlJsStatic {
    Database: new () => SqlJsDatabase;
  }

  export interface SqlJsConfig {
    locateFile?: (file: string) => string;
  }

  function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>;

  export default initSqlJs;
}
