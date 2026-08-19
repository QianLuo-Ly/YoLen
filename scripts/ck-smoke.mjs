/**
 * ClickHouse 连接逻辑集成冒烟测试（独立于 Electron 运行）。
 * 用本机 mock HTTP 服务模拟 ClickHouse 8123 接口，验证 connClickhouse.ts 的核心逻辑：
 * 建连探活 / query(format=JSON) / command(summary) / query_params 命名参数 / 库表列表 / 语句分流边界。
 * 运行：node scripts/ck-smoke.mjs
 *
 * ⚠️ 注意：本脚本复刻了 connClickhouse.ts 的驱动调用契约（isResultQuery / toQueryParams /
 * createClient 选项 / 结果解析），修改 connClickhouse.ts 时须同步本脚本，防止契约漂移。
 */
import http from 'http';
import { createClient } from '@clickhouse/client';

const PORT = 18123;

// ── Mock ClickHouse HTTP 服务 ─────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    // clickhouse-js：query 的 SQL 在 POST body；query_params 在 URL（param_p0=xxx）
    const query = body || url.searchParams.get('query') || '';
    const p0 = url.searchParams.get('param_p0');
    // 模拟服务端 {p0:String} 占位符替换（真实服务器在服务端完成）
    const substituted = query.includes('{p0:String}')
      ? query.replace('{p0:String}', `'${String(p0 ?? '').replace(/'/g, "\\'")}'`)
      : query;
    const send = (status, json, summary) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'x-clickhouse-summary': JSON.stringify(summary ?? {})
      });
      res.end(json ?? '');
    };
    if (substituted.startsWith('SELECT 1')) {
      return send(
        200,
        JSON.stringify({ meta: [{ name: '1', type: 'UInt8' }], data: [{ 1: 1 }], rows: 1 })
      );
    }
    if (substituted.includes('FROM system.databases')) {
      const sysDbs = new Set(['system', 'INFORMATION_SCHEMA', 'information_schema']);
      const all = [
        { name: 'default' },
        { name: 'system' },
        { name: 'INFORMATION_SCHEMA' },
        { name: 'information_schema' },
        { name: 'analytics' }
      ];
      const filtered = all
        .filter((r) => !sysDbs.has(r.name))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      return send(
        200,
        JSON.stringify({
          meta: [{ name: 'name', type: 'String' }],
          data: filtered,
          rows: filtered.length
        })
      );
    }
    if (substituted.includes('FROM system.tables')) {
      const engineFilter = substituted.includes("engine NOT IN ('Dictionary')");
      return send(
        200,
        JSON.stringify({
          meta: [{ name: 'name', type: 'String' }],
          data: engineFilter
            ? [{ name: 'events' }, { name: 'users' }, { name: 'users_view' }]
            : [{ name: 'events' }],
          rows: engineFilter ? 3 : 1
        })
      );
    }
    if (/^CREATE TABLE/i.test(substituted)) {
      return send(200, '');
    }
    if (/^INSERT INTO/i.test(substituted)) {
      return send(200, '', { written_rows: '2', written_bytes: '10' });
    }
    if (/^SELECT number FROM system.numbers/i.test(substituted)) {
      return send(
        200,
        JSON.stringify({
          meta: [{ name: 'number', type: 'UInt64' }],
          data: [{ number: '0' }, { number: '1' }],
          rows: 2
        })
      );
    }
    return send(400, JSON.stringify({ code: 62, message: `Syntax error: ${substituted}` }));
  });
});

// ── 复刻 connClickhouse.ts 的核心逻辑（loadDriver → require） ──────────────
const QUERY_TIMEOUT_MS = 30000;
// 与 connClickhouse.ts 的 isResultQuery 保持同步：剥离前导注释/括号后匹配首关键字
function isResultQuery(sql) {
  let rest = sql.trim();
  for (;;) {
    const before = rest;
    rest = rest.replace(/^--[^\n]*(\n|$)/, '');
    rest = rest.replace(/^#[^\n]*(\n|$)/, '');
    rest = rest.replace(/^\/\*[\s\S]*?\*\//, '');
    rest = rest.replace(/^\(+/, '');
    rest = rest.trimStart();
    if (rest === before) break;
  }
  return /^(select|show|describe|desc|explain|with)\b/i.test(rest);
}
function toQueryParams(params) {
  if (!params || params.length === 0) return undefined;
  const map = {};
  params.forEach((p, i) => (map[`p${i}`] = p));
  return map;
}
async function drainQuery(client, sql) {
  const rs = await client.query({ query: sql, format: 'JSON' });
  await rs.json();
}
async function createConnection(config) {
  const client = createClient({
    url: `http://${config.host}:${config.port}`,
    username: config.user || undefined,
    password: config.password || undefined,
    database: config.databases?.[0] ?? undefined,
    request_timeout: QUERY_TIMEOUT_MS,
    application: 'yolen'
  });
  await drainQuery(client, 'SELECT 1');
  return {
    kind: 'clickhouse',
    close: () => client.close(),
    ping: async () => drainQuery(client, 'SELECT 1'),
    query: async (sql, params) => {
      const queryParams = toQueryParams(params);
      if (isResultQuery(sql)) {
        const rs = await client.query({ query: sql, format: 'JSON', query_params: queryParams });
        const parsed = await rs.json();
        return {
          fields: (parsed.meta ?? []).map((m) => m.name),
          rows: parsed.data ?? [],
          rowCount: (parsed.data ?? []).length
        };
      }
      const res = await client.command({ query: sql, query_params: queryParams });
      const written = Number(res.summary?.['written_rows'] ?? 0);
      return { fields: [], rows: [], rowCount: Number.isFinite(written) ? written : 0 };
    },
    listDatabases: async () => {
      const sysDbs = ['system', 'INFORMATION_SCHEMA', 'information_schema']
        .map((d) => `'${d}'`)
        .join(', ');
      const rs = await client.query({
        query: `SELECT name FROM system.databases WHERE name NOT IN (${sysDbs}) ORDER BY name`,
        format: 'JSON'
      });
      const parsed = await rs.json();
      return (parsed.data ?? []).map((r) => String(r['name'] ?? '')).filter(Boolean);
    },
    listTables: async (database) => {
      const rs = await client.query({
        query:
          "SELECT name FROM system.tables WHERE database = {p0:String} AND engine NOT IN ('Dictionary') ORDER BY name",
        format: 'JSON',
        query_params: { p0: database }
      });
      const parsed = await rs.json();
      return (parsed.data ?? []).map((r) => String(r['name'] ?? '')).filter(Boolean);
    }
  };
}

// ── 断言工具 ──────────────────────────────────────────────────────────────
let failed = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!cond) failed++;
}

// ── 测试执行 ──────────────────────────────────────────────────────────────
server.listen(PORT, async () => {
  try {
    const conn = await createConnection({
      host: '127.0.0.1',
      port: PORT,
      user: 'default',
      password: '',
      databases: []
    });
    check('建连探活（SELECT 1 FORMAT JSON）成功', conn.kind === 'clickhouse');

    await conn.ping();
    check('ping 探活成功', true);

    const q = await conn.query('SELECT number FROM system.numbers LIMIT 2');
    check('query 结果 fields 来自 meta', JSON.stringify(q.fields) === '["number"]');
    check('query 结果 rows 数据正确', q.rows.length === 2 && q.rows[1]['number'] === '1');

    const cmd = await conn.query('CREATE TABLE t (x UInt8)');
    check('command（CREATE TABLE）rowCount=0', cmd.rowCount === 0);

    const ins = await conn.query('INSERT INTO t VALUES (1)');
    check('command（INSERT）rowCount=written_rows=2', ins.rowCount === 2, `got ${ins.rowCount}`);

    const dbs = await conn.listDatabases();
    check(
      'listDatabases 过滤系统库',
      JSON.stringify(dbs) === '["analytics","default"]',
      JSON.stringify(dbs)
    );

    const tables = await conn.listTables('default');
    check(
      'listTables 走 query_params 且含视图',
      JSON.stringify(tables) === '["events","users","users_view"]',
      JSON.stringify(tables)
    );

    const withParams = await conn.query(
      'SELECT name FROM system.tables WHERE database = {p0:String}',
      ['default']
    );
    check(
      'query 位置参数映射为 {p0:String}',
      withParams.rowCount === 1,
      `got ${withParams.rowCount}`
    );

    await conn.close();
    check('close 正常', true);

    // 连接失败路径：不可达端口应抛错（模拟 connectDb ok:false 场景）
    try {
      await createConnection({
        host: '127.0.0.1',
        port: 19999,
        user: 'default',
        password: '',
        databases: []
      });
      check('不可达端口应抛错', false);
    } catch (e) {
      check(
        '不可达端口抛错（ECONNREFUSED）',
        /ECONNREFUSED|connect/i.test(String(e.message ?? e)),
        String(e.message ?? e)
      );
    }
  } catch (e) {
    console.error('UNEXPECTED:', e);
    failed++;
  } finally {
    server.close();
    // ── 纯逻辑断言（无需服务器）：语句分流边界 + 字符串字面量转义 ──
    // 与 connClickhouse.ts isResultQuery / renderer sql.ts escapeSql 的语义对齐
    const routing = [
      ['SELECT 1', true],
      ['-- 统计注释\nSELECT count() FROM t', true],
      ['/* 块注释 */ SELECT 1', true],
      ['# 注释\nSELECT 1', true],
      ['(SELECT 1)', true],
      ['WITH x AS (SELECT 1) SELECT * FROM x', true],
      ['INSERT INTO t VALUES (1)', false],
      ['CREATE TABLE t (x UInt8)', false],
      ['ALTER TABLE t UPDATE x = 1 WHERE y = 2', false]
    ];
    for (const [sql, expect] of routing) {
      const got = isResultQuery(sql);
      check(
        `语句分流: ${JSON.stringify(String(sql).slice(0, 24))} → ${expect ? 'query' : 'command'}`,
        got === expect,
        `got ${got ? 'query' : 'command'}`
      );
    }
    const escapeClickhouse = (v) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const escapes = [
      ["a'b", "'a\\'b'"],
      ['a\\b', "'a\\\\b'"],
      ["a\\'b", "'a\\\\\\'b'"],
      ['末尾反斜杠\\', "'末尾反斜杠\\\\'"]
    ];
    for (const [raw, want] of escapes) {
      const got = `'${escapeClickhouse(raw)}'`;
      check(`字面量转义: ${JSON.stringify(raw)} → ${want}`, got === want, `got ${got}`);
    }
    console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
    process.exit(failed === 0 ? 0 : 1);
  }
});
