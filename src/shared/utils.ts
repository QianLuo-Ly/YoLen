import type { DbKind } from './types/db';

/**
 * 按数据库类型引用标识符（表名 / 列名 / 库名）：
 * MySQL 用反引号、PostgreSQL 用双引号、SQL Server 用方括号，标识符内的引号双写转义。
 * 主进程（DDL/SHOW 拼接）与渲染进程（SQL 生成）共用，语义统一。
 */
export function quoteIdent(kind: DbKind, name: string): string {
  if (kind === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  if (kind === 'mssql') return `[${name.replace(/]/g, ']]')}]`;
  return `"${name.replace(/"/g, '""')}"`;
}

/** 拼接远程路径（处理根目录，SSH 模块主/渲染共用） */
export function joinRemotePath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/** 统一错误信息提取（Error 取 message，其余 String 化），主/渲染进程共用 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
