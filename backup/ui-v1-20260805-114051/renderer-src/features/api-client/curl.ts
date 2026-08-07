import type { ApiBodyType, KeyValuePair, HttpMethod } from '@shared/types';

export interface ParsedCurl {
  method: HttpMethod;
  url: string;
  headers: KeyValuePair[];
  body: { type: ApiBodyType; content: string };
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
export function parseCurl(command: string): ParsedCurl | { error: string } {
  const tokens = tokenize(command.replace(/\\\r?\n/g, ' '));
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
      const next = (): string | undefined => (inlineValue !== undefined ? inlineValue : tokens[i + 1]);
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
        case '-H':
        case '--header': {
          const v = consume();
          if (v) {
            const idx = v.indexOf(':');
            if (idx > 0) {
              headers.push({ key: v.slice(0, idx).trim(), value: v.slice(idx + 1).trim(), enabled: true });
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
            headers.push({ key: 'Authorization', value: `Basic ${btoa(v)}`, enabled: true });
          }
          break;
        }
        default:
          // 其余选项（-s -L --compressed 等）忽略；不带值的 -X 等除外
          if (inlineValue === undefined && next() !== undefined && !next()!.startsWith('-')) {
            // 无法识别的带值选项，跳过其值
            i += 1;
          }
      }
    } else if (!url) {
      url = t;
    }
  }

  if (!url) return { error: '未找到请求 URL' };
  if (!/^https?:\/\//i.test(url)) return { error: 'URL 必须以 http:// 或 https:// 开头' };

  const content = bodyParts.join('');
  let type: ApiBodyType = 'text';
  if (content) {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) type = 'json';
    else if (trimmed.includes('=')) type = 'form';
  }

  return { method, url, headers, body: { type, content } };
}
