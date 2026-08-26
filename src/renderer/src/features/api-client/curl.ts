import type { ApiBodyType, KeyValuePair, HttpMethod } from '@shared/types';

export interface ParsedCurl {
  method: HttpMethod;
  url: string;
  headers: KeyValuePair[];
  body: { type: ApiBodyType; content: string };
}

/**
 * 预处理：兼容 Windows PowerShell / cmd 复制的 curl 命令。
 * - `^` + 换行 = 续行符（PowerShell 版 `\`）
 * - `^X` = 转义字符（PowerShell 里 `^"` / `^&` 表示字面引号 / 与号）
 * 处理后与 bash 风格命令统一走 tokenize。
 */
function normalizeCommand(command: string): string {
  return command
    .replace(/\^\r?\n/g, ' ') // PowerShell 续行
    .replace(/\^([\s\S])/g, '$1'); // PowerShell 转义：^X → X
}

/** 将命令文本切分为 token，处理单双引号、转义与反斜杠续行 */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      i += 1;
      let buf = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && quote === '"' && i + 1 < input.length) {
          buf += input[i + 1];
          i += 2;
        } else {
          buf += input[i];
          i += 1;
        }
      }
      i += 1; // 跳过闭合引号
      tokens.push(buf);
    } else {
      let buf = '';
      while (i < input.length && !/\s/.test(input[i])) {
        buf += input[i];
        i += 1;
      }
      // 去掉行尾的反斜杠续行符
      tokens.push(buf.replace(/\\+$/, ''));
    }
  }
  return tokens;
}

/**
 * 轻量 curl 命令解析器：支持 -X/--request、-H/--header、-d/--data/--data-raw、
 * -u/--user、URL。不支持的选项静默忽略。
 */

/** 无值布尔开关选项：出现时不消费下一个 token（如 `-s` 后紧跟 URL，误消费会导致 URL 丢失） */
const NO_VALUE_FLAGS = new Set([
  '-s',
  '--silent',
  '-S',
  '--show-error',
  '-L',
  '--location',
  '-I',
  '--head',
  '-i',
  '--include',
  '-v',
  '--verbose',
  '-k',
  '--insecure',
  '-g',
  '--globoff',
  '-f',
  '--fail',
  '-G',
  '--get',
  '-n',
  '--netrc',
  '-q',
  '--disable',
  '-0',
  '--http1.0',
  '--compressed',
  '--http1.1',
  '--http2',
  '--http2-prior-knowledge',
  '--http3'
]);

/** 可自由组合的无值短选项字符（-sL / -sS / -Lk 等组合式短开关） */
const NO_VALUE_SHORT = new Set(['s', 'S', 'L', 'I', 'i', 'v', 'k', 'g', 'f', 'G', 'n', 'q']);

function isNoValueFlag(flag: string): boolean {
  if (NO_VALUE_FLAGS.has(flag)) return true;
  // 短选项组合：-sL 等，每个字符都须是无值短选项（-o 等带值选项不在其中）
  if (flag.length > 2 && flag.startsWith('-') && !flag.startsWith('--')) {
    return [...flag.slice(1)].every((ch) => NO_VALUE_SHORT.has(ch));
  }
  return false;
}

export function parseCurl(command: string): ParsedCurl | { error: string } {
  const tokens = tokenize(normalizeCommand(command).replace(/\\\r?\n/g, ' '));
  if (tokens.length === 0) return { error: '命令为空' };

  let method: HttpMethod = 'GET';
  let url = '';
  const headers: KeyValuePair[] = [];
  const bodyParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === 'curl' || t === 'curl.exe') continue;
    if (t.startsWith('-')) {
      const flag = t.split('=')[0];
      const inlineValue = t.includes('=') ? t.slice(t.indexOf('=') + 1) : undefined;
      const next = (): string | undefined =>
        inlineValue !== undefined ? inlineValue : tokens[i + 1];
      const consume = (): string | undefined => {
        if (inlineValue !== undefined) return inlineValue;
        const v = tokens[i + 1];
        if (v !== undefined) i += 1;
        return v;
      };

      switch (flag) {
        case '-X':
        case '--request': {
          const v = consume();
          if (v) method = v.toUpperCase() as HttpMethod;
          break;
        }
        case '--url': {
          // curl --url "http://..."（浏览器开发者工具复制的 PowerShell 命令常见）
          const v = consume();
          if (v) url = v;
          break;
        }
        case '-H':
        case '--header': {
          const v = consume();
          if (v) {
            const idx = v.indexOf(':');
            if (idx > 0) {
              headers.push({
                key: v.slice(0, idx).trim(),
                value: v.slice(idx + 1).trim(),
                enabled: true
              });
            }
          }
          break;
        }
        case '-d':
        case '--data':
        case '--data-raw':
        case '--data-binary': {
          const v = consume();
          if (v) bodyParts.push(v);
          break;
        }
        case '-u':
        case '--user': {
          const v = consume();
          if (v) {
            // btoa 不支持非 ASCII（中文用户名/密码抛 DOMException），用 UTF-8 安全编码
            const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(v)));
            headers.push({ key: 'Authorization', value: `Basic ${encoded}`, enabled: true });
          }
          break;
        }
        default:
          // 布尔开关（-s -L --compressed 等）不消费值，直接忽略
          if (isNoValueFlag(flag)) break;
          // 其余未识别选项：保守跳过其值，避免误当 URL
          if (inlineValue === undefined) {
            const maybeValue = next();
            if (maybeValue !== undefined && !maybeValue.startsWith('-')) {
              i += 1;
            }
          }
      }
    } else if (!url) {
      url = t;
    }
  }

  if (!url) return { error: '未找到请求 URL' };
  if (!/^https?:\/\//i.test(url)) return { error: 'URL 必须以 http:// 或 https:// 开头' };

  // form-urlencoded 语义：-d 多段以 & 连接（bodyParts.join('&')，禁止丢分隔符）
  const content = bodyParts.join('&');
  const trimmed = content.trim();
  // 类型归入 text（raw）/ json：'form' 类型已移除（无编辑 UI 的死代码面），
  // form 语义改由 Content-Type 头承载（application/x-www-form-urlencoded）
  const type: ApiBodyType =
    content && (trimmed.startsWith('{') || trimmed.startsWith('[')) ? 'json' : 'text';
  if (
    content &&
    trimmed.includes('=') &&
    !headers.some((h) => h.key.toLowerCase() === 'content-type')
  ) {
    headers.push({
      key: 'Content-Type',
      value: 'application/x-www-form-urlencoded',
      enabled: true
    });
  }

  return { method, url, headers, body: { type, content } };
}
