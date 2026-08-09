/**
 * Redis 命令参数安全包装（引号 + 转义，支持含空格/特殊字符的值）。
 * 与主进程解析器（db.ts queryDb 的 /"((?:[^"\\]|\\.)*)"/ 与 \\(.)→$1 还原）严格兼容：
 * 只转义 `"` 与 `\`，其余字符（含换行/制表符）保留字面值，避免 JSON.stringify 的
 * \n → \\n 转义在主进程被还原成字面 n 导致数据损坏。
 */
export function redisArg(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
