/**
 * SQL 语句分类纯函数（无 electron 依赖，可 vitest 直接单测）。
 * 目前服务于 ClickHouse 连接的语句分流；其他类型如需同语义分类可直接复用。
 */

/**
 * 剥离 SQL 前导注释（-- / # 行注释、块注释）、空白与左括号，返回首关键字起始的文本。
 * 供 ClickHouse 与 SQLite 语句分流共用，避免两端各自实现导致前导注释被误判为写路径。
 */
export function stripLeadingSql(sql: string): string {
  let rest = sql.trim();
  for (;;) {
    const before = rest;
    rest = rest.replace(/^--[^\n]*(\n|$)/, '');
    rest = rest.replace(/^#[^\n]*(\n|$)/, '');
    rest = rest.replace(/^\/\*[\s\S]*?\*\//, '');
    rest = rest.replace(/^\(+/, '');
    rest = rest.trimStart();
    if (rest === before) break;
  }
  return rest;
}

/**
 * 判断语句是否返回结果集：是 → query（format=JSON），否 → command（DDL/INSERT/ALTER 等）。
 * 控制台里「-- 说明\nSELECT 1」「(SELECT 1)」等写法不能被误判为 command，否则结果集会静默丢失。
 */
export function isResultQuery(sql: string): boolean {
  return /^(select|show|describe|desc|explain|with)\b/i.test(stripLeadingSql(sql));
}
