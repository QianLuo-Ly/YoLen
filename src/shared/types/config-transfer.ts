/**
 * 配置导入导出（迁移）——跨模块聚合类型。
 *
 * 设计取舍（三类数据的处境不同，不能一刀切）：
 * 1. **连接密码（db / ssh / mq）按 `enc:` 密文原样导出**。它们是「字段级」密文，由 safeStorage
 *    绑定当前机器/账户密钥；密文换机器解不开，但代价可控——用户只需重填密码，其余配置完好。
 * 2. **API 请求 / 环境变量（api.*）不导出密文，必须导出明文**。它们是「整块 blob 加密」
 *    （见渲染层 utils/secureStore.ts）：密文换机器后整块解不开，用户丢掉的是全部请求，
 *    且**没有任何报错**（解密失败被吞掉，表现为空列表）。因此这类数据要么不导出、
 *    要么明文导出并由 UI 明确警告——两者都比「导出一个永远读不回来的文件」好。
 * 3. 两者由渲染层的「包含凭据」开关统一决定，并由 `containsSecrets` 标记随文件带走，
 *    使导入方也能给出对应警告。
 */

/** 支持的导入来源格式 */
export type ConfigImportFormat = 'yolen' | 'ssh-config' | 'postman';

/** 导出包（落盘为单个 JSON 文件） */
export interface ConfigExportBundle {
  /** 格式标识（导入时据此前置校验，避免把无关 JSON 当配置导入） */
  format: 'yolen-config';
  version: 1;
  exportedAt: number;
  /** 导出时的应用版本（排查兼容问题用） */
  appVersion: string;
  /**
   * 本文件是否含明文凭据。由主进程在**写盘前按实际内容**重新判定（见 handlers/config.ts），
   * 渲染层传入的值只作为提示之一——勾选「包含凭据」但敏感模块为空不该误报，
   * 而未勾选时 settings 里的代理密码等明文仍可能随文件外流。
   * 随文件走，使**导入方**（可能是另一台机器/另一个人）也能得到对应警告——导出方的提示帮不到他。
   */
  containsSecrets?: boolean;
  /**
   * 各模块数据：key 为主进程存储 key（如 `db.connections`），值为该模块的原始数据。
   * 不在此处逐模块建类型——迁移层只做搬运，字段形状由各模块 store 自己负责。
   */
  data: Record<string, unknown>;
}

/** 导入时的冲突处理策略 */
export type ConfigConflictStrategy = 'skip' | 'overwrite' | 'duplicate';

/** 导入结果 */
export interface ConfigImportResult {
  ok: boolean;
  /** 识别出的来源格式 */
  format?: ConfigImportFormat;
  /** 各模块成功导入的条目数（key 为模块名，如 `数据库连接`） */
  imported: Record<string, number>;
  /** 因冲突策略被跳过的条目数 */
  skipped: number;
  /** 解析过程中的非致命问题（如某条记录字段缺失被忽略），需在 UI 展示 */
  warnings: string[];
  error?: string;
}

/** 导出结果 */
export interface ConfigExportResult {
  ok: boolean;
  /** 导出文件路径；**缺省表示用户在保存对话框中取消**（取消不是错误，故 ok 仍为 true） */
  path?: string;
  /** 导出的模块条目数合计 */
  entries?: number;
  /**
   * 非致命提示（当前用于「疑似明文凭据」）。导出照常完成，但需提醒用户文件不宜外传。
   * 不阻断导出的理由：名为 password 的字段也可能是模板引用（如 `{{dbPass}}`）或占位值，
   * 一律拒绝会让导出功能不可用；给提示、让用户自决更可靠。
   */
  warnings?: string[];
  error?: string;
}
