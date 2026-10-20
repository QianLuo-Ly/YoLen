import { describe, expect, it } from 'vitest';
import {
  describeRejected,
  isApiCollection,
  isApiEnvironment,
  isApiRequestItem,
  isDbConnectionConfig,
  isMqConnectionConfig,
  isSettingsRecord,
  isSshConnectionConfig
} from './validate';

const dbConn = (partial: Record<string, unknown> = {}): unknown => ({
  id: 'db_1',
  name: '本地库',
  kind: 'mysql',
  host: 'localhost',
  port: 3306,
  user: 'root',
  password: '',
  databases: ['app'],
  ...partial
});

const mqConn = (partial: Record<string, unknown> = {}): unknown => ({
  id: 'mq_1',
  name: '本地队列',
  kind: 'rabbitmq',
  host: 'localhost',
  port: 5672,
  user: 'guest',
  password: '',
  ...partial
});

const sshConn = (partial: Record<string, unknown> = {}): unknown => ({
  id: 'ssh_1',
  name: '跳板',
  host: '10.0.0.1',
  port: 22,
  user: 'root',
  authType: 'password',
  password: '',
  privateKey: '',
  ...partial
});

const httpRequest = (partial: Record<string, unknown> = {}): unknown => ({
  id: 'req_1',
  name: '取用户',
  kind: 'http',
  method: 'GET',
  url: 'https://api.example.com/users',
  params: [],
  headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
  body: { type: 'none', content: '' },
  ...partial
});

describe('isDbConnectionConfig', () => {
  it('合法连接通过', () => {
    expect(isDbConnectionConfig(dbConn())).toBe(true);
  });

  it('缺 kind 或 kind 不在枚举内一律拒绝', () => {
    // 这正是导入脏数据最容易触发的崩溃点：dbKindMeta(undefined).defaultPort
    expect(isDbConnectionConfig({ id: 'db_1', name: 'x' })).toBe(false);
    expect(isDbConnectionConfig(dbConn({ kind: 'not-a-db' }))).toBe(false);
  });

  it('port 类型错误（字符串）拒绝', () => {
    expect(isDbConnectionConfig(dbConn({ port: '3306' }))).toBe(false);
  });

  it('databases 缺失可接受（store 读取时会补空数组），但类型错要拒', () => {
    expect(isDbConnectionConfig(dbConn({ databases: undefined }))).toBe(true);
    expect(isDbConnectionConfig(dbConn({ databases: 'app' }))).toBe(false);
  });

  it('非对象 / 数组拒绝', () => {
    expect(isDbConnectionConfig(null)).toBe(false);
    expect(isDbConnectionConfig([])).toBe(false);
    expect(isDbConnectionConfig('db_1')).toBe(false);
  });
});

describe('isMqConnectionConfig', () => {
  it('合法连接通过；kind 非法拒绝', () => {
    expect(isMqConnectionConfig(mqConn())).toBe(true);
    expect(isMqConnectionConfig(mqConn({ kind: 'nats' }))).toBe(false);
  });

  it('缺 host 拒绝', () => {
    expect(isMqConnectionConfig(mqConn({ host: undefined }))).toBe(false);
  });
});

describe('isSshConnectionConfig', () => {
  it('合法连接通过', () => {
    expect(isSshConnectionConfig(sshConn())).toBe(true);
  });

  it('authType 非法拒绝（会让连接逻辑两头都不匹配）', () => {
    expect(isSshConnectionConfig(sshConn({ authType: 'agent' }))).toBe(false);
  });

  it('jump 存在时逐字段校验，缺 host 拒绝', () => {
    expect(
      isSshConnectionConfig(
        sshConn({ jump: { host: 'jump', port: 22, user: 'root', authType: 'password' } })
      )
    ).toBe(true);
    expect(isSshConnectionConfig(sshConn({ jump: { port: 22 } }))).toBe(false);
    expect(isSshConnectionConfig(sshConn({ jump: 'jump.example.com' }))).toBe(false);
  });

  it('password / privateKey 缺失可接受（旧配置未写空串）', () => {
    expect(isSshConnectionConfig(sshConn({ password: undefined, privateKey: undefined }))).toBe(
      true
    );
  });
});

describe('isApiRequestItem', () => {
  it('http 条目缺 params / headers / body 任一即拒绝', () => {
    expect(isApiRequestItem(httpRequest())).toBe(true);
    expect(isApiRequestItem(httpRequest({ params: undefined }))).toBe(false);
    expect(isApiRequestItem(httpRequest({ headers: undefined }))).toBe(false);
    expect(isApiRequestItem(httpRequest({ body: undefined }))).toBe(false);
    expect(isApiRequestItem(httpRequest({ body: { content: '' } }))).toBe(false);
  });

  it('headers 里混入非字符串 value 拒绝', () => {
    expect(
      isApiRequestItem(httpRequest({ headers: [{ key: 'X', value: 1, enabled: true }] }))
    ).toBe(false);
  });

  it('http 条目 method 必须是已知方法', () => {
    expect(isApiRequestItem(httpRequest({ method: 'FETCH' }))).toBe(false);
  });

  it('websocket / sse 只需 kind + url（旧版可能没有 params/body）', () => {
    const ws = { id: 'req_2', name: '推送', kind: 'websocket', url: 'wss://example.com' };
    expect(isApiRequestItem(ws)).toBe(true);
  });

  it('未知 kind 拒绝', () => {
    expect(isApiRequestItem(httpRequest({ kind: 'grpc' }))).toBe(false);
  });
});

describe('isApiEnvironment / isApiCollection', () => {
  it('环境 vars 必须是 {key,value} 数组', () => {
    expect(isApiEnvironment({ id: 'env_1', name: 'dev', vars: [] })).toBe(true);
    expect(isApiEnvironment({ id: 'env_1', name: 'dev', vars: [{ key: 'a', value: 1 }] })).toBe(
      false
    );
    expect(isApiEnvironment({ id: 'env_1', name: 'dev' })).toBe(false);
  });

  it('集合缺 name 拒绝', () => {
    expect(isApiCollection({ id: 'col_1', name: '分组' })).toBe(true);
    expect(isApiCollection({ id: 'col_1' })).toBe(false);
  });
});

describe('isSettingsRecord', () => {
  it('只接受纯对象（数组写进 settings 会让所有读取方崩）', () => {
    expect(isSettingsRecord({ fontFamily: 'x' })).toBe(true);
    expect(isSettingsRecord([])).toBe(false);
    expect(isSettingsRecord('x')).toBe(false);
    expect(isSettingsRecord(null)).toBe(false);
  });
});

describe('describeRejected', () => {
  it('优先用 id / name 定位，兜底给出截断的原始值', () => {
    expect(describeRejected({ id: 'db_9' })).toBe('db_9');
    expect(describeRejected({ name: '生产库' })).toBe('生产库');
    expect(describeRejected({})).toBe('（无 id / name）');
    expect(describeRejected(42)).toBe('42');
  });
});
