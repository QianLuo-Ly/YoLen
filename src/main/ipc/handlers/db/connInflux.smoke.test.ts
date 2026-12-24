/**
 * connInflux.ts 真模块集成冒烟测试（独立 HTTP mock 模拟 InfluxDB 2.x /api/v2/query）。
 *
 * 与其他纯函数单测的差异：这里加载**真实的 connInflux 模块与官方驱动**，仅 mock 掉
 * electron 的 app.getPath（驱动目录指向临时副本）与 safeStorage/webContents（明文 token
 * 不会触达）。覆盖：探活 / 库表列表 / 查询（原始字符串保真、列并集）/ 行数截断 /
 * 取消 / 认证失败（错误信息不泄漏 token）/ 受限 Token（无 list-buckets 权限仍可建连）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

// ── electron 桩：仅提供驱动目录路径与无操作对象（明文凭据不触达 safeStorage） ──
const driverRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yolen-influx-smoke-'));
vi.mock('electron', () => ({
  app: { getPath: () => driverRoot },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: (buf: Buffer) => buf.toString('utf8')
  },
  webContents: { getAllWebContents: () => [] }
}));

// 驱动目录：<root>/drivers/node_modules/@influxdata/influxdb-client（复制真实包，零依赖单包即可）
const DRIVER_PKG = path.join(
  driverRoot,
  'drivers',
  'node_modules',
  '@influxdata',
  'influxdb-client'
);

import { createInfluxConnection } from './connInflux';
import type { DbConnectionConfig } from '@shared/types';

// ── Mock InfluxDB：annotated CSV 按查询文本分发 ─────────────────────────────
const TOKEN = 'test-token-0123456789abcdef';
let server: Server;
let port = 0;
/** 最近一次收到的请求（断言鉴权头 / org 参数用） */
let lastReq: { auth: string | null; org: string | null } = { auth: null, org: null };
/** 慢流查询的挂起响应（取消测试用：cancelTest 查询写出 3 行后挂起不断流） */
let slowRes: http.ServerResponse | null = null;

const csvHeader = (cols: string) =>
  `#datatype,string,long,dateTime:RFC3339,double,string,string\n#group,false,false,false,false,true,true\n#default,_result,,,\n${cols}\n`;

const bucketsCsv = (names: string[]) =>
  `#datatype,string,long,string\n#group,false,false,true\n#default,_result,,\n,result,table,name\n${names
    .map((n, i) => `,,${i},${n}`)
    .join('\n')}\n`;

const measurementsCsv = (names: string[]) =>
  `#datatype,string,long,string\n#group,false,false,true\n#default,_result,,\n,result,table,_value\n${names
    .map((n, i) => `,,${i},${n}`)
    .join('\n')}\n`;

const seriesRows = (n: number) =>
  csvHeader(',result,table,_time,_value,_measurement,host') +
  Array.from(
    { length: n },
    (_, i) => `,,0,2026-01-01T00:${String(i % 60).padStart(2, '0')}:00Z,0.${i % 10},cpu,serverA`
  ).join('\n') +
  '\n';

const sendCsv = (res: http.ServerResponse, csv: string) => {
  res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
  res.end(csv);
};

const sendJson = (res: http.ServerResponse, status: number, code: string, message: string) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ code, message }));
};

beforeAll(async () => {
  fs.mkdirSync(path.dirname(DRIVER_PKG), { recursive: true });
  fs.cpSync(
    path.resolve(__dirname, '../../../../..', 'node_modules/@influxdata/influxdb-client'),
    DRIVER_PKG,
    // dereference：pnpm 下 node_modules/<pkg> 是符号链接，不跟随会把链接复制到临时目录，
    // 且 Windows 无创建符号链接权限时直接 EPERM
    { recursive: true, dereference: true }
  );
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    lastReq = { auth: req.headers['authorization'] ?? null, org: url.searchParams.get('org') };
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      // 鉴权：带 token 必须匹配；不带 token 一律 401（对齐真实服务器）
      const token = lastReq.auth?.replace(/^Token\s+/i, '') ?? null;
      if (token !== TOKEN) return sendJson(res, 401, 'unauthorized', 'unauthorized access');
      if (lastReq.org === 'wrong-org')
        return sendJson(res, 404, 'not found', 'organization name "wrong-org" not found');
      // 官方驱动以 JSON body 发查询（{"query":..., "dialect":...}）
      let query = body;
      try {
        query = (JSON.parse(body) as { query?: string }).query ?? body;
      } catch {
        /* 保留原始 body */
      }
      // 受限 Token 场景：只给单个 Bucket 的读写权限 → 无 list-buckets 权限，buckets() 403
      if (lastReq.org === 'restricted-org' && query.includes('buckets()')) {
        return sendJson(res, 403, 'forbidden', 'insufficient permissions');
      }
      if (query.includes('array.from')) return sendCsv(res, measurementsCsv(['1']));
      if (query.includes('schema.measurements')) {
        if (query.includes('"big-bucket"'))
          return sendCsv(res, measurementsCsv(Array.from({ length: 501 }, (_, i) => `m${i}`)));
        if (query.includes('"other-bucket"')) return sendCsv(res, measurementsCsv([]));
        return sendCsv(res, measurementsCsv(['cpu', 'mem']));
      }
      if (query === 'buckets() |> limit(n: 1)') return sendCsv(res, bucketsCsv(['my-bucket']));
      if (query === 'buckets()') return sendCsv(res, bucketsCsv(['my-bucket', 'other-bucket']));
      if (query.includes('_measurement == "slow"')) {
        // 挂起：写出少量行后不断流，等待客户端取消
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        res.write(csvHeader(',result,table,_time,_value,_measurement,host'));
        res.write(',,0,2026-01-01T00:00:00Z,0.1,slow,serverA\n');
        slowRes = res;
        return;
      }
      if (query.includes('_measurement == "cpu"')) return sendCsv(res, seriesRows(3));
      if (query.includes('_measurement == "flood"')) return sendCsv(res, seriesRows(1500));
      return sendJson(res, 400, 'bad request', `unrecognized query: ${query.slice(0, 80)}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  slowRes?.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(driverRoot, { recursive: true, force: true });
});

const config = (over: Partial<DbConnectionConfig> = {}): DbConnectionConfig =>
  ({
    id: 'smoke-influx',
    kind: 'influxdb',
    name: 'smoke',
    host: '127.0.0.1',
    port,
    user: 'my-org',
    password: TOKEN,
    ssl: false,
    databases: [],
    ...over
  }) as unknown as DbConnectionConfig;

describe('connInflux 集成冒烟（真实模块 + mock InfluxDB HTTP）', () => {
  it('建连探活成功，请求携带 Token 头与 org 参数', async () => {
    const conn = await createInfluxConnection(config());
    expect(conn.kind).toBe('influxdb');
    expect(lastReq.auth).toBe(`Token ${TOKEN}`);
    expect(lastReq.org).toBe('my-org');
    await conn.ping!();
    await conn.close();
  });

  it('缺少 org（用户名）在建连前即报错', async () => {
    await expect(createInfluxConnection(config({ user: '' }))).rejects.toThrow(/org/);
  });

  it('主机字段带协议或端口时给出明确提示（避免拼出非法 URL 后报 DNS 错误）', async () => {
    await expect(createInfluxConnection(config({ host: 'http://127.0.0.1' }))).rejects.toThrow(
      /不要带 http/
    );
    await expect(createInfluxConnection(config({ host: '127.0.0.1:8086' }))).rejects.toThrow(
      /端口请填在/
    );
  });

  it('Token 错误 → 401 报错，且错误信息不泄漏 token 原文', async () => {
    await expect(createInfluxConnection(config({ password: 'bad-token' }))).rejects.toThrow();
    try {
      await createInfluxConnection(config({ password: 'bad-token' }));
    } catch (e) {
      const msg = String((e as Error).message);
      expect(msg).not.toContain('bad-token');
      expect(msg).not.toContain(TOKEN);
    }
  });

  it('listDatabases 返回排序后的 bucket 列表', async () => {
    const conn = await createInfluxConnection(config());
    expect(await conn.listDatabases!()).toEqual(['my-bucket', 'other-bucket']);
    await conn.close();
  });

  it('listTables 正常列表不截断；超 500 显式回传 truncated 且条数封顶 500', async () => {
    const conn = await createInfluxConnection(config());
    const small = await conn.listTables?.('my-bucket');
    expect(small).toEqual(['cpu', 'mem']);
    const big = await conn.listTables?.('big-bucket');
    expect(Array.isArray(big) ? big : big?.items).toHaveLength(500);
    expect(Array.isArray(big) ? false : big?.truncated).toBe(true);
    await conn.close();
  });

  it('受限 Token（无 list-buckets 权限）仍可建连并查询，仅列表报错', async () => {
    // 回归：探活若用 buckets()，这种 InfluxDB 官方推荐的 Custom Token 会连建连都失败
    const conn = await createInfluxConnection(config({ user: 'restricted-org' }));
    await expect(conn.listDatabases!()).rejects.toThrow(/insufficient permissions/i);
    const res = await conn.query?.(
      'from(bucket: "my-bucket") |> range(start: -1h) |> filter(fn: (r) => r._measurement == "cpu")'
    );
    expect(res?.rowCount).toBe(3);
    await conn.close();
  });

  it('query 返回原始字符串行（防纳秒精度丢失）与列并集', async () => {
    const conn = await createInfluxConnection(config());
    const res = (await conn.query?.(
      'from(bucket: "my-bucket") |> range(start: -1h) |> filter(fn: (r) => r._measurement == "cpu")'
    ))!;
    expect(res.rowCount).toBe(3);
    expect(res.fields).toContain('_time');
    expect(res.fields).toContain('_value');
    expect(res.fields).toContain('host');
    expect(typeof res.rows[0]!['_time']).toBe('string');
    expect(res.rows[0]!['_measurement']).toBe('cpu');
    await conn.close();
  });

  it('超 QUERY_ROW_LIMIT 截断：rowCount 封顶 1000，hasMore=true', async () => {
    const conn = await createInfluxConnection(config());
    const res = await conn.query!(
      'from(bucket: "my-bucket") |> filter(fn: (r) => r._measurement == "flood")'
    );
    expect(res.rowCount).toBe(1000);
    expect(res.hasMore).toBe(true);
    await conn.close();
  });

  it('取消：查询期注册的取消回调命中飞行中的 query，以「查询已取消」结束', async () => {
    const conn = await createInfluxConnection(config());
    let cancel: (() => void) | undefined;
    const pending = conn.query!(
      'from(bucket: "my-bucket") |> filter(fn: (r) => r._measurement == "slow")',
      undefined,
      undefined,
      {
        registerCancel: (fn) => {
          cancel = fn;
        }
      }
    );
    // 等待查询发出并收到首行（服务端挂起流）
    await new Promise((r) => setTimeout(r, 300));
    expect(cancel, 'query 应在飞行中注册本次查询专属的取消回调').toBeTypeOf('function');
    await cancel!();
    await expect(pending).rejects.toThrow('查询已取消');
    await conn.close();
  });
});
