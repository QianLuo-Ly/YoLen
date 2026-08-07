import { dbKindMeta, type DbKind } from '@shared/types';

/** 解析结果：从连接串提取的连接参数 */
export interface ParsedConnectionString {
  kind: DbKind;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** 支持的连接串协议 → 数据库类型 */
const SCHEME_RE: Array<[RegExp, DbKind]> = [
  [/^jdbc:mysql:\/\//i, 'mysql'],
  [/^jdbc:postgres(?:ql)?:\/\//i, 'postgres'],
  [/^rediss?:\/\//i, 'redis'],
  [/^mongodb(?:\+srv)?:\/\//i, 'mongodb'],
  [/^https?:\/\//i, 'es']
];

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 解析连接串（JDBC / Redis / MongoDB / HTTP），自动回填 host/port/database/user/password。
 * 支持形如：
 * - jdbc:mysql://user:pass@192.168.0.49:3306/db?useUnicode=true&...
 * - jdbc:postgresql://user:pass@host:5432/db?ssl=true
 * - redis://user:pass@host:6379/3
 * - mongodb://user:pass@host:27017/db?authSource=admin
 * - http://host:9200  /  https://user:pass@host:9243
 */
export function parseConnectionString(input: string): ParsedConnectionString | null {
  const s = input.trim();
  for (const [re, kind] of SCHEME_RE) {
    if (!re.test(s)) continue;
    let rest = s.replace(re, '');
    // 认证段 user:pass@（取最后一个 @，兼容密码含 @）
    let auth = '';
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      auth = rest.slice(0, at);
      rest = rest.slice(at + 1);
    }
    // query 参数
    let query = '';
    const q = rest.indexOf('?');
    if (q >= 0) {
      query = rest.slice(q + 1);
      rest = rest.slice(0, q);
    }
    // host:port/database
    let hostport = rest;
    let database = '';
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      hostport = rest.slice(0, slash);
      database = rest.slice(slash + 1);
    }
    // host:port（支持 [IPv6]:port）
    let host = hostport;
    let port = 0;
    if (host.startsWith('[')) {
      const close = host.indexOf(']');
      if (close >= 0) {
        const after = host.slice(close + 1);
        host = host.slice(1, close);
        if (after.startsWith(':') && /^\d+$/.test(after.slice(1))) {
          port = Number(after.slice(1));
        }
      }
    } else {
      const colon = hostport.lastIndexOf(':');
      if (colon > 0 && /^\d+$/.test(hostport.slice(colon + 1))) {
        port = Number(hostport.slice(colon + 1));
        host = hostport.slice(0, colon);
      }
    }
    // 认证解析（user:pass）
    let user = '';
    let password = '';
    if (auth) {
      const ac = auth.indexOf(':');
      if (ac >= 0) {
        user = safeDecode(auth.slice(0, ac));
        password = safeDecode(auth.slice(ac + 1));
      } else {
        user = safeDecode(auth);
      }
    }
    // query 中也可能带 user/password
    const params = new URLSearchParams(query);
    if (!user) user = params.get('user') ?? params.get('username') ?? '';
    if (!password) password = params.get('password') ?? '';
    if (!port) port = dbKindMeta(kind).defaultPort;
    return {
      kind,
      host: host || 'localhost',
      port,
      database,
      user,
      password
    };
  }
  return null;
}
