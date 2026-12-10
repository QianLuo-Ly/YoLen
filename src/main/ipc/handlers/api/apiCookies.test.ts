import { describe, expect, it, vi } from 'vitest';

// apiCookies.ts 顶部 import electron（app / ipcMain），单测环境无 Electron 运行时，用 stub 隔离，
// 仅测纯逻辑（解析 / 匹配 / 脱敏 / 合并），IO 与 handler 不在覆盖范围内。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/yolen-test' },
  ipcMain: { handle: () => undefined }
}));

import {
  applySetCookieHeaders,
  buildCookieHeader,
  cookiePathMatches,
  defaultCookiePath,
  domainMatches,
  isPublicSuffix,
  mergeCookieHeader,
  normalizeCookieStore,
  parseSetCookie,
  pruneExpired,
  sanitizeCookieValue,
  selectCookiesForUrl,
  toApiCookie,
  type StoredCookie
} from './apiCookies';

const URL_BASE = 'https://api.example.com/v1/users';

/** 构造内部记录（默认 hostOnly） */
function cookie(over: Partial<StoredCookie> = {}): StoredCookie {
  return {
    domain: 'api.example.com',
    path: '/',
    name: 'sid',
    value: 'abc123',
    secure: false,
    httpOnly: false,
    hostOnly: true,
    expires: null,
    created: 0,
    ...over
  };
}

describe('isPublicSuffix（保守 PSL 判定）', () => {
  it('单标签一律视为公共后缀', () => {
    expect(isPublicSuffix('com')).toBe(true);
    expect(isPublicSuffix('localhost')).toBe(true);
    expect(isPublicSuffix('')).toBe(true);
  });

  it('常见多级公共后缀也被拒绝', () => {
    expect(isPublicSuffix('co.uk')).toBe(true);
    expect(isPublicSuffix('com.cn')).toBe(true);
  });

  it('可注册域不是公共后缀', () => {
    expect(isPublicSuffix('example.com')).toBe(false);
    expect(isPublicSuffix('shop.co.uk')).toBe(false);
  });
});

describe('parseSetCookie（Set-Cookie 解析）', () => {
  it('解析基本 name=value，无 Path 时按请求路径推导默认 path', () => {
    const c = parseSetCookie('sid=abc123', URL_BASE, 1000);
    expect(c).not.toBeNull();
    expect(c).toMatchObject({
      name: 'sid',
      value: 'abc123',
      domain: 'api.example.com',
      path: '/v1',
      hostOnly: true,
      expires: null
    });
  });

  it('Expires 内含逗号不被误切分', () => {
    const c = parseSetCookie('a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/', URL_BASE, 0);
    expect(c?.expires).toBe(Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'));
    expect(c?.path).toBe('/');
  });

  it('Max-Age 优先于 Expires', () => {
    const now = 1_000_000;
    const c = parseSetCookie(
      'a=1; Expires=Wed, 21 Oct 2030 00:00:00 GMT; Max-Age=60',
      URL_BASE,
      now
    );
    expect(c?.expires).toBe(now + 60_000);
  });

  it('Max-Age<=0 视为立即过期', () => {
    const now = 1_000_000;
    const c = parseSetCookie('a=1; Max-Age=0', URL_BASE, now);
    expect(c?.expires).toBe(now - 1);
  });

  it('Domain 属性去掉前导点并转为域 cookie（hostOnly=false）', () => {
    const c = parseSetCookie('a=1; Domain=.Example.com', URL_BASE, 0);
    expect(c).toMatchObject({ domain: 'example.com', hostOnly: false });
  });

  it('Domain 与请求主机不匹配时丢弃（防第三方域注入）', () => {
    expect(parseSetCookie('a=1; Domain=evil.com', URL_BASE, 0)).toBeNull();
  });

  it('公共后缀不能当 Domain（否则 .com 级 cookie 会泄漏给同 TLD 的所有站点）', () => {
    // 单标签：a.com 返回 Domain=com，domainMatches 会放行 → 必须由公共后缀判定拦下
    expect(parseSetCookie('a=1; Domain=com', 'https://a.com/', 0)).toBeNull();
    // 常见多级公共后缀同理
    expect(parseSetCookie('a=1; Domain=co.uk', 'https://shop.co.uk/', 0)).toBeNull();
    // 可注册域（含子域）仍然合法
    expect(parseSetCookie('a=1; Domain=example.com', 'https://api.example.com/', 0)).not.toBeNull();
    expect(
      parseSetCookie('a=1; Domain=shop.co.uk', 'https://www.shop.co.uk/', 0)
    ).not.toBeNull();
  });

  it('Secure / HttpOnly 标记被解析', () => {
    const c = parseSetCookie('a=1; Secure; HttpOnly', URL_BASE, 0);
    expect(c?.secure).toBe(true);
    expect(c?.httpOnly).toBe(true);
  });

  it('空名 / 无等号 / 非 URL 输入返回 null', () => {
    expect(parseSetCookie('=v', URL_BASE, 0)).toBeNull();
    expect(parseSetCookie('novalue', URL_BASE, 0)).toBeNull();
    expect(parseSetCookie('a=1', 'not-a-url', 0)).toBeNull();
  });
});

describe('defaultCookiePath（RFC 6265 §5.1.4）', () => {
  it('取到最后一个斜杠之前', () => {
    expect(defaultCookiePath('/v1/users')).toBe('/v1');
    expect(defaultCookiePath('/a/b/c')).toBe('/a/b');
  });

  it('根路径 / 或非绝对路径回退 /', () => {
    expect(defaultCookiePath('/')).toBe('/');
    expect(defaultCookiePath('/abc')).toBe('/');
    expect(defaultCookiePath('')).toBe('/');
    expect(defaultCookiePath('relative')).toBe('/');
  });
});

describe('domainMatches / cookiePathMatches', () => {
  it('域匹配：精确或子域', () => {
    expect(domainMatches('example.com', 'example.com')).toBe(true);
    expect(domainMatches('example.com', 'api.example.com')).toBe(true);
    expect(domainMatches('example.com', 'notexample.com')).toBe(false);
  });

  it('路径匹配：等值、前缀且边界为 /', () => {
    expect(cookiePathMatches('/a', '/a')).toBe(true);
    expect(cookiePathMatches('/a', '/a/b')).toBe(true);
    expect(cookiePathMatches('/a/', '/a/b')).toBe(true);
    expect(cookiePathMatches('/a', '/ab')).toBe(false);
    expect(cookiePathMatches('/a', '/')).toBe(false);
  });
});

describe('selectCookiesForUrl（回填选择）', () => {
  const now = 1000;

  it('按域与路径匹配，且长路径优先', () => {
    const list = [
      cookie({ name: 'root', path: '/' }),
      cookie({ name: 'deep', path: '/v1' }),
      cookie({ name: 'other', path: '/v2' })
    ];
    const picked = selectCookiesForUrl(list, URL_BASE, now);
    expect(picked.map((c) => c.name)).toEqual(['deep', 'root']);
  });

  it('secure cookie 仅走 https', () => {
    const list = [cookie({ name: 's', secure: true })];
    expect(selectCookiesForUrl(list, 'http://api.example.com/', now)).toHaveLength(0);
    expect(selectCookiesForUrl(list, 'https://api.example.com/', now)).toHaveLength(1);
  });

  it('过期 cookie 被排除；session cookie 保留', () => {
    const list = [cookie({ name: 'x', expires: now - 1 }), cookie({ name: 'y' })];
    expect(selectCookiesForUrl(list, URL_BASE, now).map((c) => c.name)).toEqual(['y']);
  });

  it('hostOnly cookie 不匹配子域', () => {
    const list = [cookie({ name: 'h', domain: 'example.com', hostOnly: true })];
    expect(selectCookiesForUrl(list, URL_BASE, now)).toHaveLength(0);
  });
});

describe('buildCookieHeader / mergeCookieHeader', () => {
  it('构造 Cookie 头并去重同名', () => {
    const header = buildCookieHeader([
      cookie({ name: 'a', value: '1' }),
      cookie({ name: 'a', value: '2' })
    ]);
    expect(header).toBe('a=1');
  });

  it('手填 Cookie 优先于 jar 回填，且合并不同名', () => {
    expect(mergeCookieHeader('a=manual', 'a=jar; b=jar')).toBe('a=manual; b=jar');
    expect(mergeCookieHeader('', 'b=jar')).toBe('b=jar');
    expect(mergeCookieHeader('a=manual', '')).toBe('a=manual');
  });
});

describe('applySetCookieHeaders（写入表）', () => {
  it('同 domain/path/name 覆盖而非追加', () => {
    const now = 5000;
    let table = parseSetCookie('sid=old', URL_BASE, now)
      ? [parseSetCookie('sid=old', URL_BASE, now)!]
      : [];
    table = applySetCookieHeaders(table, ['sid=new'], URL_BASE, now);
    expect(table).toHaveLength(1);
    expect(table[0].value).toBe('new');
  });

  it('过期条目在应用后被清理', () => {
    const now = 5000;
    const initial = [cookie({ name: 'stale', expires: now - 1 })];
    const next = applySetCookieHeaders(initial, ['fresh=1'], URL_BASE, now);
    expect(next.map((c) => c.name)).toEqual(['fresh']);
  });
});

describe('pruneExpired / sanitize / toApiCookie / normalizeCookieStore', () => {
  it('pruneExpired 只保留未过期', () => {
    const now = 100;
    expect(
      pruneExpired([cookie({ expires: 99 }), cookie({ name: 'y' })], now).map((c) => c.name)
    ).toEqual(['y']);
  });

  it('值脱敏：>4 位保留前 4 位 + ***，否则全隐藏', () => {
    expect(sanitizeCookieValue('abcdefgh')).toBe('abcd***');
    expect(sanitizeCookieValue('abc')).toBe('***');
  });

  it('toApiCookie 输出脱敏值并省略未设 flags', () => {
    const api = toApiCookie(cookie({ value: 'secret-token', secure: false, httpOnly: false }));
    expect(api.value).toBe('secr***');
    expect(api.secure).toBeUndefined();
    expect(api.httpOnly).toBeUndefined();
    expect(api.expires).toBeUndefined();
  });

  it('normalizeCookieStore 丢弃损坏项并接受合法项', () => {
    const raw = {
      cookies: [
        { domain: 'a.com', path: '/', name: 'k', value: 'v' },
        { domain: 'b.com', path: '/', name: 'bad' }, // 缺 value
        'nope'
      ]
    };
    const out = normalizeCookieStore(raw);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('k');
  });

  it('normalizeCookieStore 对非对象输入返回空表', () => {
    expect(normalizeCookieStore(null)).toEqual([]);
    expect(normalizeCookieStore({ cookies: 'x' })).toEqual([]);
  });
});
