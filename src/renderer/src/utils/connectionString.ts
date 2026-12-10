import { dbKindMeta, type DbKind } from '@shared/types';

/** 解析结果：从连接串提取的连接参数 */
export interface ParsedConnectionString {
  kind: DbKind;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** 是否启用 SSL（PG 的 sslmode/ssl 参数；ClickHouse 的 clicks:// 或 ssl 参数；未指定为 undefined） */
  ssl?: boolean;
  /** 文件型数据库路径（SQLite jdbc:sqlite:...） */
  filePath?: string;
}

/** 支持的连接串协议 → 数据库类型 */
const SCHEME_RE: Array<[RegExp, DbKind]> = [
  [/^jdbc:mysql:\/\//i, 'mysql'],
  [/^jdbc:mariadb:\/\//i, 'mariadb'],
  // Doris 走 MySQL 协议（FE query 端口 9030），官方亦提供 jdbc:doris:// 前缀
  [/^jdbc:doris:\/\//i, 'doris'],
  // TiDB 官方 JDBC 即 MySQL Connector/J（多数场景粘贴的是 jdbc:mysql://）；
  // jdbc:tidb:// 为部分工具导出的写法，同样归到 TiDB
  [/^jdbc:tidb:\/\//i, 'tidb'],
  // OceanBase 官方 JDBC 前缀（MySQL 模式，默认 2881）
  [/^jdbc:oceanbase:\/\//i, 'oceanbase'],
  [/^jdbc:postgres(?:ql)?:\/\//i, 'postgres'],
  // 达梦官方 JDBC 为 jdbc:dm://host:5236?schema=SYSDBA；自定义 dm:// 同形（模式名也可写在路径段）
  [/^jdbc:dm:\/\//i, 'dm'],
  [/^dm:\/\//i, 'dm'],
  [/^rediss?:\/\//i, 'redis'],
  [/^mongodb(?:\+srv)?:\/\//i, 'mongodb'],
  // ClickHouse 官方 JS 客户端走 HTTP 接口（8123）；原生 clickhouse:// 仅解析 host/port，端口按串内值或默认 8123；
  // clicks:// 为 TLS 变体（默认端口 8443，隐含 SSL 开启）
  [/^jdbc:clickhouse:\/\//i, 'clickhouse'],
  [/^clickhouse:\/\//i, 'clickhouse'],
  [/^clicks:\/\//i, 'clickhouse'],
  // InfluxDB 2.x 自定义 scheme（无官方 JDBC）：influxdb://org:token@host:8086/bucket?ssl=true
  [/^influxdb:\/\//i, 'influxdb'],
  [/^https?:\/\//i, 'es'],
  // SQLite JDBC 连接串：jdbc:sqlite:/path/to/db（无协议 URL 格式，直接文件路径）
  [/^jdbc:sqlite:/i, 'sqlite']
];

/**
 * 解析 Oracle JDBC thin 连接串：
 * jdbc:oracle:thin:user/pass@host:1521:XE（SID 格式）
 * jdbc:oracle:thin:@//host:1521/serviceName（service 格式）
 * service 即数据库字段（config.databases[0]），SID 与 service 在 thin 驱动下均可连接。
 */
function parseOracle(input: string): ParsedConnectionString {
  const rest = input.replace(/^jdbc:oracle:thin:/i, '').replace(/^@/, '');
  // 认证段 user/pass@（薄客户端常见写法）
  let auth = '';
  let addr = rest;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    auth = rest.slice(0, at);
    addr = rest.slice(at + 1);
  }
  let user = '';
  let password = '';
  if (auth) {
    const slash = auth.indexOf('/');
    if (slash >= 0) {
      user = auth.slice(0, slash);
      password = auth.slice(slash + 1);
    } else {
      user = auth;
    }
  }
  // //host:1521/service 或 host:1521:SID 或 host:1521
  let hostport = addr.replace(/^\/\//, '');
  let service = '';
  const slash = hostport.indexOf('/');
  if (slash >= 0) {
    service = hostport.slice(slash + 1);
    hostport = hostport.slice(0, slash);
  } else {
    // SID 格式：host:1521:SID（冒号分隔）
    const parts = hostport.split(':');
    if (parts.length >= 3) {
      service = parts.slice(2).join(':');
      hostport = parts.slice(0, 2).join(':');
    }
  }
  let host = hostport;
  let port = 0;
  const colon = hostport.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(hostport.slice(colon + 1))) {
    port = Number(hostport.slice(colon + 1));
    host = hostport.slice(0, colon);
  }
  return {
    kind: 'oracle',
    host: host || 'localhost',
    port: port || dbKindMeta('oracle').defaultPort,
    database: service,
    user: safeDecode(user),
    password: safeDecode(password)
  };
}

/**
 * 解析 SQL Server JDBC 连接串（分号参数格式，非 ?query）：
 * jdbc:sqlserver://host:1433;databaseName=db;user=sa;password=xxx;encrypt=true;trustServerCertificate=true
 * database 在 databaseName 参数、凭据在 user/password 参数、SSL 在 encrypt 参数。
 */
function parseSqlServer(input: string): ParsedConnectionString {
  const rest = input.replace(/^jdbc:sqlserver:\/\//i, '');
  const segs = rest.split(';');
  const hostport = segs[0] ?? '';
  const params = new URLSearchParams();
  for (const seg of segs.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq < 0) continue;
    params.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
  }
  let host = hostport;
  let port = 0;
  const colon = hostport.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(hostport.slice(colon + 1))) {
    port = Number(hostport.slice(colon + 1));
    host = hostport.slice(0, colon);
  }
  const rawSsl = params.get('encrypt');
  return {
    kind: 'mssql',
    host: host || 'localhost',
    port: port || dbKindMeta('mssql').defaultPort,
    database: params.get('databaseName') ?? params.get('database') ?? '',
    user: params.get('user') ?? '',
    password: params.get('password') ?? '',
    // encrypt=true → 启用 SSL（与 mssql 连接 options.encrypt 对应）
    ssl: rawSsl != null && rawSsl !== '' ? rawSsl.toLowerCase() === 'true' : undefined
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 连接地址格式化：user@host:port（无 user 时 host:port）。
 * IPv6 地址需方括号包裹（含冒号的 host 视为 IPv6；hostname / IPv4 无冒号不受影响），
 * 否则 user@::1:22 会被误读。侧栏描述 / 会话标题 / 标签等展示统一。
 */
export function formatConnAddress(host: string, port: number, user?: string): string {
  const fmtHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return user ? `${user}@${fmtHost}:${port}` : `${fmtHost}:${port}`;
}

/**
 * 解析连接串（JDBC / Redis / MongoDB / HTTP），自动回填 host/port/database/user/password。
 * 支持形如：
 * - jdbc:mysql://user:pass@192.168.0.49:3306/db?useUnicode=true&...
 * - jdbc:postgresql://user:pass@host:5432/db?ssl=true
 * - redis://user:pass@host:6379/3
 * - mongodb://user:pass@host:27017/db?authSource=admin
 * - jdbc:clickhouse://user:pass@host:8123/db  /  clickhouse://user:pass@host:8123/db
 * - influxdb://org:token@host:8086/bucket?ssl=true（InfluxDB 2.x 自定义 scheme）
 * - http://host:9200  /  https://user:pass@host:9243
 */
export function parseConnectionString(input: string): ParsedConnectionString | null {
  const s = input.trim();
  // SQL Server JDBC 走分号参数格式（独立分支）
  if (/^jdbc:sqlserver:\/\//i.test(s)) {
    return parseSqlServer(s);
  }
  // Oracle JDBC thin 格式（独立分支：@ 分隔的 host:port:service 结构）
  if (/^jdbc:oracle:thin:/i.test(s)) {
    return parseOracle(s);
  }
  // SQLite JDBC：jdbc:sqlite:/path/to/db（文件路径，无 host/port）
  if (/^jdbc:sqlite:/i.test(s)) {
    const filePath = s.replace(/^jdbc:sqlite:/i, '').trim();
    return {
      kind: 'sqlite',
      host: '',
      port: 0,
      database: '',
      user: '',
      password: '',
      ssl: undefined,
      filePath
    };
  }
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
    // 达梦：模式名既可能写在路径段，也可能写在 ?schema= 参数（官方 JDBC 常见写法）
    if (kind === 'dm' && !database) database = params.get('schema') ?? '';
    // clicks:// 为 TLS 变体，缺省端口 8443（其余类型按元数据默认端口）
    const isClicks = kind === 'clickhouse' && /^clicks:\/\//i.test(s);
    if (!port) port = isClicks ? 8443 : dbKindMeta(kind).defaultPort;
    // SSL 参数：PG 的 sslmode（require/verify-ca/verify-full → 开，disable → 关）或 ssl=true/false；
    // ClickHouse 的 clicks:// 隐含开启、ssl 参数可显式指定；
    // InfluxDB 的 ssl=true/false 显式指定（https 前缀场景建议直接用 influxdb:// + ssl=true）；
    // 其余类型（mysql 的 useSSL 等）暂不映射，避免「填了不生效」的误导
    let ssl: boolean | undefined;
    if (kind === 'postgres') {
      const rawSsl = params.get('sslmode') ?? params.get('ssl');
      if (rawSsl != null && rawSsl !== '') {
        const v = rawSsl.toLowerCase();
        ssl = v !== 'disable' && v !== 'false' && v !== '0';
      }
    } else if (kind === 'clickhouse') {
      const rawSsl = params.get('ssl');
      if (rawSsl != null && rawSsl !== '') {
        const v = rawSsl.toLowerCase();
        ssl = v !== 'false' && v !== '0';
      } else {
        ssl = isClicks || undefined;
      }
    } else if (kind === 'influxdb') {
      const rawSsl = params.get('ssl');
      if (rawSsl != null && rawSsl !== '') {
        ssl = rawSsl.toLowerCase() !== 'false' && rawSsl.toLowerCase() !== '0';
      }
    }
    return {
      kind,
      host: host || 'localhost',
      port,
      database,
      user,
      password,
      ssl
    };
  }
  return null;
}
