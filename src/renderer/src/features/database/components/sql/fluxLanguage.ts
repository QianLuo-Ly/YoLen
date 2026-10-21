import { StreamLanguage, type StringStream } from '@codemirror/language';

/**
 * Flux 控制台语法高亮（CodeMirror 无官方 Flux 语言包，用轻量 stream tokenizer）。
 *
 * 为什么不复用 SQL 语言扩展：`sql()` 会给 Flux 脚本弹 SQL 关键字补全，而补全弹窗在
 * Prec.highest 上按 Enter 接受候选 —— 用户在 Flux 控制台回车执行时会被「接受补全」吃掉。
 * 这里只做高亮、不做补全（Flux 补全需 schema/函数签名感知，不在当前范围）。
 *
 * token 类型用 CodeMirror 的 legacy 名（comment/string/number/keyword/operator），
 * StreamLanguage 内置映射到 t.comment 等 tag，控制台既有配色（consoleHighlight）直接生效。
 * 保守取舍：不能确定语义的一律回退 null / variableName，宁可少上色也不误染整行。
 */

/** Flux 常用关键字与标准库函数（不追求完整：命中率高的一批即可，漏掉的只是少了颜色） */
const KEYWORDS = new Set([
  // 语言结构
  'import',
  'option',
  'builtin',
  'package',
  'return',
  'if',
  'then',
  'else',
  'and',
  'or',
  'not',
  'exists',
  'true',
  'false',
  'null',
  'testcase',
  // 查询管道与常用函数
  'from',
  'range',
  'filter',
  'fn',
  'r',
  'sort',
  'columns',
  'desc',
  'limit',
  'offset',
  'group',
  'mean',
  'sum',
  'count',
  'min',
  'max',
  'reduce',
  'map',
  'yield',
  'window',
  'every',
  'period',
  'aggregateWindow',
  'fill',
  'keep',
  'drop',
  'rename',
  'join',
  'union',
  'pivot',
  'duplicate',
  'schema',
  'measurements',
  'bucket',
  'buckets',
  'start',
  'stop',
  'time',
  'display'
]);

/**
 * 单行 tokenizer（导出供单测直接驱动 StringStream）。
 * 注意 Flux 的 `//` 是注释、`"..."` 是字符串、`-24h` 这类 duration 按数字上色。
 */
export function fluxToken(stream: StringStream): string | null {
  if (stream.eatSpace()) return null;
  // 行注释
  if (stream.match('//')) {
    stream.skipToEnd();
    return 'comment';
  }
  // 块注释（单行内闭合；跨行块注释不续染——Flux 中极罕见，换取实现无状态）
  if (stream.match('/*')) {
    while (!stream.eol() && !stream.match('*/')) stream.next();
    return 'comment';
  }
  // 双引号字符串（未闭合则吞到行尾，避免嵌套错乱）
  if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string';
  // 数字 / duration（-24h、1m、30d）
  if (stream.match(/^-?\d+(?:\.\d+)?(?:[a-z]+)?/)) return 'number';
  // 标识符：关键字上色，其余当变量（t.name 规则）。
  // 注意 StringStream.match(RegExp) 运行时返回**匹配数组**（类型声明写的是 string），
  // 且已经消费了文本——不能用 typeof 判 string，String(...) 统一取值即可。
  const word = stream.match(/^[A-Za-z_][A-Za-z0-9_]*/);
  if (word) return KEYWORDS.has(String(word)) ? 'keyword' : 'variableName';
  // 多字符运算符优先，避免 `=>` 被拆成两个字符
  if (stream.match(/^(?:==|!=|>=|<=|=~|!~|=>|[-+*/%<>!=])/)) return 'operator';
  stream.next();
  return null;
}

/** Flux 语言扩展（仅高亮） */
export const fluxLanguage = StreamLanguage.define({ name: 'flux', token: fluxToken });
