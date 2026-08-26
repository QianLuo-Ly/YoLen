/**
 * Redis 命令参数安全包装（引号 + 转义，支持含空格/特殊字符的值）。
 * 与主进程解析器（db.ts queryDb 的 /"((?:[^"\\]|\\.)*)"/ 与 \\(.)→$1 还原）严格兼容：
 * 只转义 `"` 与 `\`，其余字符（含换行/制表符）保留字面值，避免 JSON.stringify 的
 * \n → \\n 转义在主进程被还原成字面 n 导致数据损坏。
 */
export function redisArg(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Redis 类型 → 读取值的命令（string/hash/list/set/zset；未知类型返回 undefined） */
export function redisValueCommand(type: string, key: string): string | undefined {
  const cmdMap: Record<string, string> = {
    string: `GET ${redisArg(key)}`,
    hash: `HGETALL ${redisArg(key)}`,
    list: `LRANGE ${redisArg(key)} 0 -1`,
    set: `SMEMBERS ${redisArg(key)}`,
    zset: `ZRANGE ${redisArg(key)} 0 -1 WITHSCORES`
  };
  return cmdMap[type];
}

/**
 * ZSET WITHSCORES 结果重组：返回 [member, score, member, score...]，
 * 两两配对为 {member, score} 便于表格展示与删除定位。
 */
export function pairZsetRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const pairs: Record<string, unknown>[] = [];
  for (let i = 0; i + 1 < rows.length; i += 2) {
    pairs.push({
      member: String(rows[i].value ?? ''),
      score: String(rows[i + 1].value ?? '')
    });
  }
  return pairs;
}

/**
 * HASH HGETALL 结果重组：主进程返回扁平 [field1, value1, field2, value2...]，
 * 两两配对为 {field, value} 便于表格展示、就地编辑（HSET field value）与删除定位（HDEL field）。
 */
export function pairHashRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const pairs: Record<string, unknown>[] = [];
  for (let i = 0; i + 1 < rows.length; i += 2) {
    pairs.push({
      field: String(rows[i].value ?? ''),
      value: String(rows[i + 1].value ?? '')
    });
  }
  return pairs;
}
