/** 数据库类型 */
export type DbKind = 'mysql' | 'postgres';

/** 数据库连接配置（可保存到本地） */
export interface DbConnectionConfig {
  id: string;
  name: string;
  kind: DbKind;
  host: string;
  port: number;
  user: string;
  password: string;
  /** 已选定加载的数据库（可多选，旧版单值 database 字段会自动迁移） */
  databases: string[];
}

/** 连接测试 / 建立连接的结果 */
export interface DbConnectResult {
  ok: boolean;
  /** 连接错误信息（ok 为 false 时） */
  error?: string;
}

/** 数据库/表列表结果（带错误信息，便于侧栏展示原因） */
export interface DbListResult {
  ok: boolean;
  items: string[];
  error?: string;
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
}

/** 表字段列表结果 */
export interface DbFieldsResult {
  ok: boolean;
  fields: DbFieldInfo[];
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
}
