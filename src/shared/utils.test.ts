import { describe, expect, it } from 'vitest';
import {
  assertNever,
  buildQueryString,
  detectJsonFormat,
  joinRemotePath,
  messageOf,
  messageOfCause,
  quoteIdent,
  resolveTlsMode,
  stripAnsi
} from './utils';
describe('quoteIdent', () => {
  it('mysql 协议族（mysql / mariadb / doris）+ clickhouse 用反引号并双写转义', () => {
    expect(quoteIdent('mysql', 'user`table')).toBe('`user``table`');
    expect(quoteIdent('mariadb', 'user`table')).toBe('`user``table`');
    expect(quoteIdent('doris', 'user`table')).toBe('`user``table`');
    expect(quoteIdent('clickhouse', 't')).toBe('`t`');
  });
  it('mssql 用方括号并双写转义', () => {
    expect(quoteIdent('mssql', 'a]b')).toBe('[a]]b]');
  });
  it('其余（pg / sqlite）用双引号并双写转义', () => {
    expect(quoteIdent('postgres', 'a"b')).toBe('"a""b"');
    expect(quoteIdent('sqlite', 't')).toBe('"t"');
  });
});

describe('buildQueryString', () => {
  it('仅追加已启用参数并正确编码', () => {
    const url = buildQueryString('https://api.example.com/x', [
      { key: 'a', value: '1', enabled: true },
      { key: 'b', value: '2', enabled: false },
      { key: 'c', value: 'x y', enabled: true }
    ]);
    expect(url).toBe('https://api.example.com/x?a=1&c=x+y');
  });
  it('URL 非法时原样返回（不抛异常）', () => {
    expect(buildQueryString('not a url', [])).toBe('not a url');
  });
});

describe('detectJsonFormat', () => {
  it('trim 后 { / [ 开头判定为 json', () => {
    expect(detectJsonFormat('{"a":1}')).toBe('json');
    expect(detectJsonFormat('  [1,2]')).toBe('json');
  });
  it('其余为 text（含空串）', () => {
    expect(detectJsonFormat('hello')).toBe('text');
    expect(detectJsonFormat('')).toBe('text');
  });
});

describe('messageOf / joinRemotePath', () => {
  it('messageOf 提取 Error.message，其余 String 化', () => {
    expect(messageOf(new Error('boom'))).toBe('boom');
    expect(messageOf(42)).toBe('42');
    expect(messageOf(null)).toBe('null');
  });
  it('messageOfCause 解包 error.cause（fetch failed 场景），无 cause 时回落 message', () => {
    const cause = new Error('ECONNREFUSED 127.0.0.1:8080');
    const fetchFailed = new Error('fetch failed');
    (fetchFailed as { cause?: unknown }).cause = cause;
    expect(messageOfCause(fetchFailed)).toBe('ECONNREFUSED 127.0.0.1:8080');
    expect(messageOfCause(new Error('plain'))).toBe('plain');
    expect(messageOfCause(42)).toBe('42');
  });
  it('joinRemotePath 处理根目录与普通目录', () => {
    expect(joinRemotePath('/', 'a.txt')).toBe('/a.txt');
    expect(joinRemotePath('/home/u', 'a.txt')).toBe('/home/u/a.txt');
  });
  it('assertNever 抛出（穷尽性兜底：理论不可达，到达即分支脱节）', () => {
    expect(() => assertNever('x' as never)).toThrow('未处理的类型：x');
    expect(() => assertNever('x' as never, '自定义信息')).toThrow('自定义信息');
  });
});

describe('resolveTlsMode（TLS 校验策略判定，db / mq / ssh 共用单一事实源）', () => {
  it('显式选择优先（含「已导入 CA 但仍选择放宽」的调试场景）', () => {
    expect(resolveTlsMode('verify')).toBe('verify');
    expect(resolveTlsMode('insecure')).toBe('insecure');
  });

  it('未设置 → verify：默认严格校验，不再静默放行自签名', () => {
    // 历史行为是「未导入 CA 就 insecure」，等于默认关闭证书链校验（可被中间人解密窃取口令）。
    // 自签名场景必须显式选择「放宽」或导入 CA，默认路径不允许降级。
    expect(resolveTlsMode(undefined)).toBe('verify');
  });
});

describe('stripAnsi', () => {
  const esc = String.fromCharCode(27);
  it('剥离 CSI 颜色/光标序列，保留正文', () => {
    expect(stripAnsi(`${esc}[31m红色${esc}[0m`)).toBe('红色');
    expect(stripAnsi(`光标${esc}[2J`)).toBe('光标');
  });
  it('剥离 OSC/DCS（标题/超链接，以 BEL 或 ESC \\ 终止）', () => {
    expect(stripAnsi(`${esc}]0;标题${String.fromCharCode(7)}`)).toBe('');
    expect(stripAnsi(`${esc}]8;;https://x.com${esc}\\链接${esc}]8;;${esc}\\`)).toBe('链接');
  });
  it('剥离其余 C0 控制字符（保留 Tab/换行/回车）', () => {
    expect(stripAnsi(`a${String.fromCharCode(1)}b\tc\nd\r`)).toBe('ab\tc\nd\r');
  });
  it('无转义文本原样返回', () => {
    expect(stripAnsi('hello world')).toBe('hello world');
  });
});
