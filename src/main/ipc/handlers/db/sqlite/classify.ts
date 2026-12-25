/**
 * SQLite 语句分类纯函数（无 electron / 无驱动依赖，主线程与 worker 线程共用）：
 * 判定一条 SQL 走「读路径」（prepare + step 逐行取）还是「写路径」（run + 落盘）。
 *
 * 单独成文件的理由：worker 线程不能加载 connSqlite（那里间接依赖 electron），
 * 但两边都要用同一套判定——复制一份就等着两边漂移（读判成写会多落一次盘，
 * 写判成读会静默丢弃改动，是数据正确性问题）。
 */

import { stripLeadingSql } from '../sqlClassify';

/**
 * 判定 `WITH ...` 语句的主语句是否为写操作（写 CTE）。
 *
 * 不能用 `/\b(insert|update|...)\b/` 整体匹配：CTE 正文、列名、字符串字面量里出现
 * 这些词（`msg LIKE '%delete%'`、`inserted_at`）会造成误判，把合法读 CTE 送进 db.run
 * （结果被丢弃还触发无谓落盘）。做法：先剥掉注释与字符串/引号字面量，再对 CTE 的
 * 括号组做配平扫描——跳过每个 `name [(cols)] AS (...)` 平衡组，首个组外的关键字即主语句。
 */
export function isWriteCteStatement(sql: string): boolean {
  const s = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
  const start = s.search(/\S/);
  if (start === -1 || !/^with\b/i.test(s.slice(start))) return false;
  let depth = 0;
  let sawGroup = false; // 已完整越过至少一个 `(...)` 平衡组
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) sawGroup = true;
    } else if (depth === 0 && sawGroup && !/\s/.test(c)) {
      // 括号组外首个非空白字符：逗号 = 还有下一个 CTE，其余即主语句关键字
      if (c === ',') {
        sawGroup = false;
        continue;
      }
      return /^(insert|update|delete|replace)\b/i.test(s.slice(i));
    }
  }
  return false; // 结构异常（未闭合等）按读路径处理，保持旧行为
}

/** 该 SQL 是否需要走读路径（SELECT / EXPLAIN / 读 CTE），否则按写路径执行 */
export function isReadStatement(sql: string): boolean {
  const trimmed = stripLeadingSql(sql).toLowerCase();
  if (trimmed.startsWith('explain')) return true;
  if (trimmed.startsWith('select')) return true;
  // WITH ... INSERT/UPDATE/DELETE 是**写语句**（写 CTE），必须走写路径落盘——
  // 只按前缀 startsWith('with') 判读会把写 CTE 当查询执行后跳过持久化，改动静默丢失
  if (trimmed.startsWith('with')) return !isWriteCteStatement(sql);
  return false;
}
