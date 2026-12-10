import { describe, expect, it } from 'vitest';
import { formatConnAddress, parseConnectionString } from './connectionString';

describe('formatConnAddress（连接地址展示）', () => {
  it('IPv4 / hostname 常规拼接', () => {
    expect(formatConnAddress('10.0.0.1', 22, 'root')).toBe('root@10.0.0.1:22');
    expect(formatConnAddress('example.com', 22)).toBe('example.com:22');
  });
  it('IPv6 地址补方括号（防 user@::1:22 误读）', () => {
    expect(formatConnAddress('::1', 22, 'root')).toBe('root@[::1]:22');
    expect(formatConnAddress('fe80::1', 22)).toBe('[fe80::1]:22');
  });
  it('已带方括号的 IPv6 不重复包裹', () => {
    expect(formatConnAddress('[::1]', 22, 'root')).toBe('root@[::1]:22');
  });
});

describe('parseConnectionString（连接串自动解析）', () => {
  it('jdbc:mysql 基础解析（含 query 参数忽略）', () => {
    const r = parseConnectionString(
      'jdbc:mysql://root:pw@host:3306/app?useUnicode=true&characterEncoding=utf8'
    );
    expect(r).toMatchObject({
      kind: 'mysql',
      host: 'host',
      port: 3306,
      user: 'root',
      password: 'pw',
      database: 'app'
    });
  });
  it('jdbc:mariadb', () => {
    expect(parseConnectionString('jdbc:mariadb://u:p@h:3307/db')?.kind).toBe('mariadb');
  });
  it('jdbc:doris → doris（FE query 端口 9030）', () => {
    const r = parseConnectionString('jdbc:doris://root:123@10.0.0.1:9030/olap');
    expect(r).toMatchObject({
      kind: 'doris',
      host: '10.0.0.1',
      port: 9030,
      user: 'root',
      password: '123',
      database: 'olap'
    });
  });
  it('jdbc:postgresql 的 sslmode 映射', () => {
    expect(parseConnectionString('jdbc:postgresql://u:p@h:5432/db?sslmode=require')?.ssl).toBe(
      true
    );
    expect(parseConnectionString('jdbc:postgresql://u:p@h:5432/db?sslmode=disable')?.ssl).toBe(
      false
    );
  });
  it('redis:// 解析 db 编号', () => {
    expect(parseConnectionString('redis://u:p@h:6379/3')).toMatchObject({
      kind: 'redis',
      database: '3'
    });
  });
  it('mongodb:// 解析', () => {
    const r = parseConnectionString('mongodb://u:p@h:27017/mydb?authSource=admin');
    expect(r).toMatchObject({
      kind: 'mongodb',
      host: 'h',
      port: 27017,
      database: 'mydb',
      user: 'u',
      password: 'p'
    });
  });
  it('clickhouse / clicks（TLS 变体）', () => {
    expect(parseConnectionString('jdbc:clickhouse://u:p@h:8123/db')).toMatchObject({
      kind: 'clickhouse',
      port: 8123
    });
    expect(parseConnectionString('clicks://u:p@h:8443/db')).toMatchObject({
      kind: 'clickhouse',
      port: 8443,
      ssl: true
    });
  });
  it('http(s) → es', () => {
    expect(parseConnectionString('http://h:9200')?.kind).toBe('es');
    expect(parseConnectionString('https://u:p@h:9243')).toMatchObject({ kind: 'es', port: 9243 });
  });
  it('influxdb:// 解析（org:token 认证段 + ssl 参数）', () => {
    expect(
      parseConnectionString('influxdb://myorg:my-token@h:8086/metrics?ssl=true')
    ).toMatchObject({
      kind: 'influxdb',
      host: 'h',
      port: 8086,
      database: 'metrics',
      user: 'myorg',
      password: 'my-token',
      ssl: true
    });
    expect(parseConnectionString('influxdb://myorg@h')).toMatchObject({
      kind: 'influxdb',
      port: 8086,
      ssl: undefined
    });
  });
  it('jdbc:sqlserver 分号参数格式（databaseName/user/password/encrypt）', () => {
    const r = parseConnectionString(
      'jdbc:sqlserver://h:1433;databaseName=app;user=sa;password=x;encrypt=true;trustServerCertificate=true'
    );
    expect(r).toMatchObject({
      kind: 'mssql',
      host: 'h',
      port: 1433,
      database: 'app',
      user: 'sa',
      password: 'x',
      ssl: true
    });
  });
  it('jdbc:oracle:thin SID 与 service 两种格式', () => {
    const sid = parseConnectionString('jdbc:oracle:thin:scott/tiger@h:1521:XE');
    expect(sid).toMatchObject({
      kind: 'oracle',
      host: 'h',
      port: 1521,
      database: 'XE',
      user: 'scott',
      password: 'tiger'
    });
    const svc = parseConnectionString('jdbc:oracle:thin:@//h:1521/orclpdb');
    expect(svc).toMatchObject({ kind: 'oracle', database: 'orclpdb', user: '' });
  });
  it('jdbc:sqlite 文件路径', () => {
    const r = parseConnectionString(String.raw`jdbc:sqlite:C:\data\app.db`);
    expect(r).toMatchObject({ kind: 'sqlite', filePath: String.raw`C:\data\app.db` });
  });
  it('达梦：jdbc:dm:// 取 host/port，模式名来自 ?schema= 或路径段', () => {
    expect(parseConnectionString('jdbc:dm://SYSDBA:pass@127.0.0.1:5236?schema=SYSDBA')).toMatchObject({
      kind: 'dm',
      host: '127.0.0.1',
      port: 5236,
      database: 'SYSDBA',
      user: 'SYSDBA',
      password: 'pass'
    });
    expect(parseConnectionString('dm://SYSDBA:pass@10.0.0.9/YDTEST')).toMatchObject({
      kind: 'dm',
      host: '10.0.0.9',
      port: 5236,
      database: 'YDTEST'
    });
  });
  it('无法识别的输入返回 null', () => {
    expect(parseConnectionString('not a connection string')).toBeNull();
    expect(parseConnectionString('')).toBeNull();
  });
});
