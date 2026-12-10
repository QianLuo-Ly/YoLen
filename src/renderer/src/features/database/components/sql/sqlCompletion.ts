import { completeFromList, ifNotIn } from '@codemirror/autocomplete';
import type { Completion, CompletionSource } from '@codemirror/autocomplete';
import type { DbKind } from '@shared/types';

/**
 * SQL 控制台常用函数补全：按数据库类型分发（公共集 + 各类型独有集），
 * 选中后自动带左括号（COUNT( 等），与 lang-sql 自带的关键字补全、schema 表名补全合并展示。
 * detail 为函数类别说明，在补全弹窗中显示。
 */

type FnDef = [label: string, detail: string];

/** 各类型通用函数 */
const COMMON: FnDef[] = [
  // 聚合
  ['COUNT', '聚合函数'],
  ['SUM', '聚合函数'],
  ['AVG', '聚合函数'],
  ['MIN', '聚合函数'],
  ['MAX', '聚合函数'],
  // 窗口
  ['RANK', '窗口函数'],
  ['DENSE_RANK', '窗口函数'],
  ['ROW_NUMBER', '窗口函数'],
  ['NTILE', '窗口函数'],
  ['LEAD', '窗口函数'],
  ['LAG', '窗口函数'],
  ['FIRST_VALUE', '窗口函数'],
  ['LAST_VALUE', '窗口函数'],
  // 空值 / 类型
  ['COALESCE', '空值处理'],
  ['NULLIF', '空值处理'],
  ['CAST', '类型转换'],
  ['CONVERT', '类型转换'],
  // 字符串
  ['CONCAT', '字符串'],
  ['SUBSTRING', '字符串'],
  ['LENGTH', '字符串'],
  ['UPPER', '字符串'],
  ['LOWER', '字符串'],
  ['TRIM', '字符串'],
  ['REPLACE', '字符串'],
  // 数学
  ['ROUND', '数学'],
  ['CEIL', '数学'],
  ['FLOOR', '数学'],
  ['ABS', '数学'],
  ['MOD', '数学'],
  ['POWER', '数学'],
  // 日期
  ['NOW', '日期'],
  ['EXTRACT', '日期']
];

/** MySQL 独有 */
const MYSQL: FnDef[] = [
  ['GROUP_CONCAT', '聚合函数'],
  ['IFNULL', '空值处理'],
  ['CONCAT_WS', '字符串'],
  ['SUBSTRING_INDEX', '字符串'],
  ['LEFT', '字符串'],
  ['RIGHT', '字符串'],
  ['DATE_FORMAT', '日期'],
  ['DATE_ADD', '日期'],
  ['DATE_SUB', '日期'],
  ['CURRENT_DATE', '日期'],
  ['CURRENT_TIMESTAMP', '日期'],
  ['JSON_EXTRACT', 'JSON'],
  ['JSON_UNQUOTE', 'JSON']
];

/** PostgreSQL 独有 */
const POSTGRES: FnDef[] = [
  ['string_agg', '聚合函数'],
  ['array_agg', '聚合函数'],
  ['TO_CHAR', '字符串'],
  ['DATE_TRUNC', '日期'],
  ['CURRENT_DATE', '日期'],
  ['CURRENT_TIME', '日期'],
  ['CURRENT_TIMESTAMP', '日期']
];

/** SQL Server 独有 */
const MSSQL: FnDef[] = [
  ['ISNULL', '空值处理'],
  ['CHARINDEX', '字符串'],
  ['LEFT', '字符串'],
  ['RIGHT', '字符串'],
  ['GETDATE', '日期'],
  ['DATEADD', '日期'],
  ['DATEDIFF', '日期'],
  ['CURRENT_TIMESTAMP', '日期']
];

/** ClickHouse 独有（lang-sql 无 ClickHouse 方言，用标准 SQL 兜底 + 函数补全补齐） */
const CLICKHOUSE: FnDef[] = [
  ['now', '日期'],
  ['today', '日期'],
  ['yesterday', '日期'],
  ['toDate', '类型转换'],
  ['toDateTime', '类型转换'],
  ['toString', '类型转换'],
  ['toUInt64', '类型转换'],
  ['toFloat64', '类型转换'],
  ['uniq', '聚合函数'],
  ['quantile', '聚合函数'],
  ['groupArray', '聚合函数'],
  ['arrayJoin', '数组'],
  ['arrayMap', '数组'],
  ['tuple', '数组'],
  ['multiIf', '条件'],
  ['splitByChar', '字符串'],
  ['concat', '字符串'],
  ['length', '字符串'],
  ['lower', '字符串'],
  ['upper', '字符串'],
  ['substring', '字符串']
];

/** Oracle 独有 */
const ORACLE: FnDef[] = [
  ['NVL', '空值处理'],
  ['NVL2', '空值处理'],
  ['DECODE', '条件'],
  ['TO_CHAR', '字符串'],
  ['TO_DATE', '类型转换'],
  ['TO_NUMBER', '类型转换'],
  ['INSTR', '字符串'],
  ['SUBSTR', '字符串'],
  ['LENGTH', '字符串'],
  ['ROUND', '数学'],
  ['SYSDATE', '日期'],
  ['SYSTIMESTAMP', '日期'],
  ['TRUNC', '日期/数学'],
  ['GREATEST', '比较'],
  ['LEAST', '比较']
];

/** 类型 → 独有函数集（未列出的类型（如 redis/mongo/es）不进入控制台，无需处理） */
const KIND_FUNCTIONS: Partial<Record<DbKind, FnDef[]>> = {
  // MariaDB 与 MySQL 语法兼容，复用同一函数补全集；Doris 函数集同样以 MySQL 兼容为主
  mysql: MYSQL,
  mariadb: MYSQL,
  doris: MYSQL,
  postgres: POSTGRES,
  oracle: ORACLE,
  // 达梦兼容 Oracle 语法族（NVL/DECODE/TO_CHAR 等），函数补全沿用同一套；
  // 独有的 LISTAGG / WM_CONCAT 等按需再加，不在本期范围
  dm: ORACLE,
  mssql: MSSQL,
  clickhouse: CLICKHOUSE,
  // SQLite 无独立方言补全，标准集 COMMON 已覆盖其常用函数
  sqlite: []
};

function toCompletions(defs: FnDef[]): Completion[] {
  return defs.map(([label, detail]) => ({
    label,
    // 选中后直接带左括号，光标停在括号内继续输入参数
    apply: `${label}(`,
    type: 'function',
    detail,
    // 高于 schema 表名（boost 0），低于关键字（boost 100）
    boost: 50
  }));
}

/** 生成指定类型的函数补全源：字符串/注释/引号标识符内不触发 */
export function sqlFunctionCompletion(kind: DbKind | undefined): CompletionSource {
  const list = [...COMMON, ...(kind ? (KIND_FUNCTIONS[kind] ?? []) : [])];
  return ifNotIn(
    ['String', 'LineComment', 'BlockComment', 'QuotedIdentifier'],
    completeFromList(toCompletions(list))
  );
}
