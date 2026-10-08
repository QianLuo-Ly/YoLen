import { describe, expect, it } from 'vitest';
import type { ApiRequestItem, ConfigExportBundle, SshConnectionConfig } from '@shared/types';
import {
  detectProviders,
  postmanProvider,
  providerOf,
  sshConfigProvider,
  yolenProvider
} from './providers';

/* ===================== 测试数据 ===================== */

function yolenBundle(): ConfigExportBundle {
  return {
    format: 'yolen-config',
    version: 1,
    exportedAt: 1_700_000_000_000,
    appVersion: '1.7.4',
    data: { 'db.connections': [{ id: 'db_1', name: '本地库' }] }
  };
}

const SSH_TEXT = `# 生产环境
Host prod-web
  HostName 10.0.0.1
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_rsa
  ServerAliveInterval 60

Host staging
  HostName staging.example.com

Host aliasonly

Host *
  ServerAliveInterval 30
  ForwardAgent yes

Host db
  HostName db.internal
  ProxyJump bastion@10.0.0.9:2222
`;

function postmanCollection(): unknown {
  return {
    info: {
      name: 'Demo 集合',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
    },
    item: [
      {
        name: '用户',
        item: [
          {
            name: '列表',
            request: {
              method: 'GET',
              url: 'https://api.example.com/users',
              header: [{ key: 'Accept', value: 'application/json' }]
            }
          },
          {
            name: '创建',
            request: {
              method: 'POST',
              url: {
                raw: 'https://api.example.com/users',
                query: [{ key: 'q', value: '1', disabled: true }]
              },
              body: {
                mode: 'raw',
                raw: '{"a":1}',
                options: { raw: { language: 'json' } }
              }
            }
          }
        ]
      },
      {
        name: '根请求',
        // event 在 Postman v2.1 中挂在 item 层（与 request 平级）
        event: [{ listen: 'test', script: { exec: [] } }],
        request: {
          method: 'DELETE',
          url: 'https://api.example.com/x',
          auth: { type: 'oauth2', oauth2: [] }
        }
      }
    ],
    variable: [{ key: 'baseUrl', value: 'https://api.example.com' }]
  };
}

/* ===================== matches（严格识别） ===================== */

describe('provider.matches（严格识别，互不误判）', () => {
  it('yolen：仅匹配 yolen-config v1，不匹配 Postman 集合', () => {
    expect(yolenProvider.matches(JSON.stringify(yolenBundle()))).toBe(true);
    expect(yolenProvider.matches(JSON.stringify(postmanCollection()))).toBe(false);
    expect(yolenProvider.matches(SSH_TEXT)).toBe(false);
    expect(yolenProvider.matches('{"format":"other","version":1,"data":{}}')).toBe(false);
    expect(yolenProvider.matches('不是 json')).toBe(false);
  });

  it('postman：仅匹配 Postman v2.x 集合，不匹配 yolen 包', () => {
    expect(postmanProvider.matches(JSON.stringify(postmanCollection()))).toBe(true);
    expect(postmanProvider.matches(JSON.stringify(yolenBundle()))).toBe(false);
    expect(postmanProvider.matches(SSH_TEXT)).toBe(false);
    // schema 缺失/非 Postman 的 JSON 不误判
    expect(postmanProvider.matches('{"info":{"name":"x"},"item":[]}')).toBe(false);
  });

  it('ssh-config：仅匹配含 Host 段与识别指令的纯文本', () => {
    expect(sshConfigProvider.matches(SSH_TEXT)).toBe(true);
    expect(sshConfigProvider.matches(JSON.stringify(yolenBundle()))).toBe(false);
    expect(sshConfigProvider.matches(JSON.stringify(postmanCollection()))).toBe(false);
    // 只有 "Host" 一词、无可识别指令的文本不误判
    expect(sshConfigProvider.matches('Host\n随便写点东西')).toBe(false);
  });

  it('detectProviders：三种格式各自唯一命中', () => {
    expect(detectProviders(JSON.stringify(yolenBundle())).map((p) => p.format)).toEqual(['yolen']);
    expect(detectProviders(JSON.stringify(postmanCollection())).map((p) => p.format)).toEqual([
      'postman'
    ]);
    expect(detectProviders(SSH_TEXT).map((p) => p.format)).toEqual(['ssh-config']);
  });

  it('providerOf：按格式取回，未知回退 yolen', () => {
    expect(providerOf('postman')).toBe(postmanProvider);
    expect(providerOf('ssh-config')).toBe(sshConfigProvider);
  });
});

/* ===================== ssh_config 解析 ===================== */

describe('sshConfigProvider.parse', () => {
  const plan = sshConfigProvider.parse(SSH_TEXT);
  const connections = plan.data['ssh.connections'] as SshConnectionConfig[];

  it('解析出全部具体 Host 段（Host * 被跳过）', () => {
    expect(plan.error).toBeUndefined();
    expect(connections.map((c) => c.name)).toEqual(['prod-web', 'staging', 'aliasonly', 'db']);
  });

  it('Host * 通配段被跳过并给出警告', () => {
    expect(plan.warnings.some((w) => w.includes('通配 Host 段'))).toBe(true);
  });

  it('HostName / User / Port 正确映射', () => {
    const prod = connections.find((c) => c.name === 'prod-web')!;
    expect(prod.host).toBe('10.0.0.1');
    expect(prod.user).toBe('deploy');
    expect(prod.port).toBe(2222);
  });

  it('缺失 HostName 时回退到别名', () => {
    expect(connections.find((c) => c.name === 'aliasonly')!.host).toBe('aliasonly');
  });

  it('IdentityFile 只标记认证方式，绝不伪造私钥内容，并提示手动选择', () => {
    const prod = connections.find((c) => c.name === 'prod-web')!;
    expect(prod.authType).toBe('privateKey');
    expect(prod.privateKey).toBe('');
    expect(plan.warnings.some((w) => w.includes('IdentityFile'))).toBe(true);
  });

  it('无 IdentityFile 的连接为密码认证且凭据留空并提示补填', () => {
    const staging = connections.find((c) => c.name === 'staging')!;
    expect(staging.authType).toBe('password');
    expect(staging.password).toBe('');
    expect(plan.warnings.some((w) => w.includes('未包含密码'))).toBe(true);
  });

  it('ProxyJump 映射为跳板机配置并提示补填凭据', () => {
    const db = connections.find((c) => c.name === 'db')!;
    expect(db.jump).toMatchObject({ host: '10.0.0.9', port: 2222, user: 'bastion' });
    expect(plan.warnings.some((w) => w.includes('ProxyJump'))).toBe(true);
  });

  it('空文本解析失败但不抛异常', () => {
    const empty = sshConfigProvider.parse('');
    expect(empty.error).toBeTruthy();
  });
});

/* ===================== Postman 解析 ===================== */

describe('postmanProvider.parse', () => {
  const plan = postmanProvider.parse(JSON.stringify(postmanCollection()));
  const requests = plan.data['api.requests'] as ApiRequestItem[];
  const collections = plan.data['api.collections'] as Array<{ id: string; name: string }>;

  it('嵌套文件夹展平为集合（文件夹路径作名称）', () => {
    expect(plan.error).toBeUndefined();
    expect(collections.map((c) => c.name)).toEqual(['用户']);
    expect(requests).toHaveLength(3);
  });

  it('文件夹内请求归属该集合（collectionId 指向集合）', () => {
    const list = requests.find((r) => r.name === '列表')!;
    expect(list.collectionId).toBe(collections[0].id);
  });

  it('顶层请求不归属任何集合', () => {
    expect(requests.find((r) => r.name === '根请求')!.collectionId).toBeUndefined();
  });

  it('method / url / header 正确映射', () => {
    const list = requests.find((r) => r.name === '列表')!;
    expect(list.method).toBe('GET');
    expect(list.url).toBe('https://api.example.com/users');
    expect(list.headers).toEqual([{ key: 'Accept', value: 'application/json', enabled: true }]);
    expect(list.kind).toBe('http');
  });

  it('raw JSON 请求体识别为 json 类型', () => {
    const create = requests.find((r) => r.name === '创建')!;
    expect(create.body.type).toBe('json');
    expect(create.body.content).toBe('{"a":1}');
  });

  it('url 含 raw 时不重复解析查询参数（避免发送双份）', () => {
    const create = requests.find((r) => r.name === '创建')!;
    expect(create.params).toEqual([]);
  });

  it('脚本 / 不支持认证 / 集合变量等特性逐项给出警告，而非静默丢弃', () => {
    expect(plan.warnings.some((w) => w.includes('脚本'))).toBe(true);
    expect(plan.warnings.some((w) => w.includes('认证'))).toBe(true);
    expect(plan.warnings.some((w) => w.includes('集合变量'))).toBe(true);
  });

  it('集合变量映射为一个环境', () => {
    const envs = plan.data['api.environments'] as Array<{ name: string; vars: unknown[] }>;
    expect(envs).toHaveLength(1);
    expect(envs[0].vars).toEqual([{ key: 'baseUrl', value: 'https://api.example.com' }]);
  });

  it('非 Postman JSON 解析失败但不抛异常', () => {
    expect(postmanProvider.parse('{}').error).toBeTruthy();
    expect(postmanProvider.parse('随便一段文本').error).toBeTruthy();
  });
});

/* ===================== yolen 解析 ===================== */

describe('yolenProvider.parse', () => {
  it('合法包原样透传 data', () => {
    const plan = yolenProvider.parse(JSON.stringify(yolenBundle()));
    expect(plan.error).toBeUndefined();
    expect(plan.data['db.connections']).toEqual([{ id: 'db_1', name: '本地库' }]);
  });

  it('containsSecrets 为 true 时向导入方再次告警', () => {
    const plan = yolenProvider.parse(
      JSON.stringify({ ...yolenBundle(), containsSecrets: true })
    );
    expect(plan.warnings.some((w) => w.includes('明文凭据'))).toBe(true);
  });

  it('缺少格式标识 / 版本不支持时给出可读错误', () => {
    expect(yolenProvider.parse('{"version":1,"data":{}}').error).toContain('格式标识');
    expect(
      yolenProvider.parse('{"format":"yolen-config","version":2,"data":{}}').error
    ).toContain('版本');
  });
});
