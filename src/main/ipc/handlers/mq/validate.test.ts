import { describe, expect, it } from 'vitest';
import {
  checkBindingParams,
  checkBody,
  checkConnectConfig,
  checkConsumerGroupId,
  checkDestName,
  checkId,
  checkKafkaTopicName,
  checkOffsetResetMode,
  checkOptionalNumber,
  checkPort,
  checkResetOffset,
  checkTailCount
} from './validate';

/** 合法连接配置样例（RabbitMQ 全字段） */
function validConfig(): Record<string, unknown> {
  return {
    id: 'conn-1',
    kind: 'rabbitmq',
    name: '测试连接',
    host: 'localhost',
    port: 5672,
    user: 'guest',
    password: 'enc:xxx',
    vhost: '/',
    ssl: false
  };
}

describe('checkId / checkName 类校验', () => {
  it('合法 id 通过；空 / 非字符串 / 超长拒绝', () => {
    expect(checkId('conn-1')).toBeNull();
    expect(checkId('')).toContain('不能为空');
    expect(checkId(42)).toContain('类型不合法');
    expect(checkId('x'.repeat(254))).toContain('超长');
  });
});

describe('checkPort（端口范围）', () => {
  it('1-65535 通过；越界 / 非数字 / NaN 拒绝', () => {
    expect(checkPort(5672)).toBeNull();
    expect(checkPort(1)).toBeNull();
    expect(checkPort(65535)).toBeNull();
    expect(checkPort(0)).toContain('超出范围');
    expect(checkPort(70000)).toContain('超出范围');
    expect(checkPort('5672')).toContain('不合法');
    expect(checkPort(NaN)).toContain('不合法');
  });
});

describe('checkBody（消息体 1MB 上限，§5.1）', () => {
  it('普通消息通过；超 1MB 拒绝', () => {
    expect(checkBody('hello')).toBeNull();
    expect(checkBody('x'.repeat(1024 * 1024))).toBeNull();
    expect(checkBody('x'.repeat(1024 * 1024 + 1))).toContain('超长');
    expect(checkBody(123)).toContain('类型不合法');
  });
});

describe('checkTailCount（拉取条数）', () => {
  it('1-500 通过；越界 / 非数字拒绝', () => {
    expect(checkTailCount(20)).toBeNull();
    expect(checkTailCount(1)).toBeNull();
    expect(checkTailCount(500)).toBeNull();
    expect(checkTailCount(0)).toContain('超出范围');
    expect(checkTailCount(501)).toContain('超出范围');
    expect(checkTailCount('20')).toContain('不合法');
  });
});

describe('checkDestName（目的地名称）', () => {
  it('非空 + ≤255 通过；空 / 超长拒绝', () => {
    expect(checkDestName('order.queue')).toBeNull();
    expect(checkDestName('')).toContain('不能为空');
    expect(checkDestName('x'.repeat(256))).toContain('超长');
  });
});

describe('checkOptionalNumber（可选数值）', () => {
  it('undefined / null 合法；越界拒绝', () => {
    expect(checkOptionalNumber(undefined, '管理端口', 1, 65535)).toBeNull();
    expect(checkOptionalNumber(8161, '管理端口', 1, 65535)).toBeNull();
    expect(checkOptionalNumber(0, '管理端口', 1, 65535)).toContain('超出范围');
    expect(checkOptionalNumber(NaN, '管理端口', 1, 65535)).toContain('不合法');
  });
});

describe('checkConnectConfig（连接配置结构校验，§5.2）', () => {
  it('合法 RabbitMQ 配置：通过', () => {
    expect(checkConnectConfig(validConfig())).toBeNull();
  });

  it('非对象 / 数组：拒绝', () => {
    expect(checkConnectConfig(null)).toContain('不合法');
    expect(checkConnectConfig([])).toContain('不合法');
  });

  it('缺 id / 缺 kind：拒绝', () => {
    const noId = validConfig();
    delete noId['id'];
    expect(checkConnectConfig(noId)).toContain('连接 id');
    const noKind = validConfig();
    noKind['kind'] = undefined;
    expect(checkConnectConfig(noKind)).toContain('不支持');
  });

  it('kind 白名单：未知类型拒绝', () => {
    const cfg = validConfig();
    cfg['kind'] = 'rocketmq-unknown';
    expect(checkConnectConfig(cfg)).toContain('不支持');
    // rocketmq / pulsar 是合法类型（驱动层给「开发中」提示，此处应通过）
    const rocket = validConfig();
    rocket['kind'] = 'rocketmq';
    expect(checkConnectConfig(rocket)).toBeNull();
    const pulsar = validConfig();
    pulsar['kind'] = 'pulsar';
    expect(checkConnectConfig(pulsar)).toBeNull();
  });

  it('host / port / user / password 校验', () => {
    const badHost = validConfig();
    badHost['host'] = 42;
    expect(checkConnectConfig(badHost)).toContain('主机');
    const badPort = validConfig();
    badPort['port'] = 99999;
    expect(checkConnectConfig(badPort)).toContain('端口');
    const badUser = validConfig();
    badUser['user'] = 'x'.repeat(300);
    expect(checkConnectConfig(badUser)).toContain('用户名');
    const badPass = validConfig();
    badPass['password'] = 'x'.repeat(1_400_001);
    expect(checkConnectConfig(badPass)).toContain('密码');
  });

  it('类型差异字段：rabbitmq vhost / ssl；activemq adminPort/adminSsl', () => {
    const badVhost = validConfig();
    badVhost['vhost'] = 123;
    expect(checkConnectConfig(badVhost)).toContain('VHost');
    const badSsl = validConfig();
    badSsl['ssl'] = 'yes';
    expect(checkConnectConfig(badSsl)).toContain('SSL');
    const amq = { ...validConfig(), kind: 'activemq', adminPort: 8161, adminSsl: true };
    expect(checkConnectConfig(amq)).toBeNull();
    const badAdminPort = { ...amq, adminPort: 0 };
    expect(checkConnectConfig(badAdminPort)).toContain('管理端口');
  });
});

describe('checkConnectConfig：RocketMQ 分支', () => {
  const rocket = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...validConfig(),
    kind: 'rocketmq',
    port: 8081,
    ...extra
  });

  it('基础配置 / ssl 布尔 / 消费组均通过', () => {
    expect(checkConnectConfig(rocket())).toBeNull();
    expect(checkConnectConfig(rocket({ ssl: true }))).toBeNull();
    expect(checkConnectConfig(rocket({ consumerGroup: 'yolen-preview' }))).toBeNull();
    expect(checkConnectConfig(rocket({ ssl: false, consumerGroup: '' }))).toBeNull();
  });

  it('ssl 非布尔拒绝', () => {
    expect(checkConnectConfig(rocket({ ssl: 'yes' }))).toContain('SSL');
  });

  it('自定义 CA / 客户端证书显式拒绝（驱动 createSsl() 不支持，收了参数就是误导）', () => {
    expect(checkConnectConfig(rocket({ tlsCa: 'enc:CA==' }))).toContain('不支持自定义 CA');
    expect(checkConnectConfig(rocket({ tlsClientCert: 'enc:C==' }))).toContain('不支持自定义 CA');
    expect(checkConnectConfig(rocket({ tlsClientKey: 'enc:K==' }))).toContain('不支持自定义 CA');
  });

  it('消费组类型 / 控制字符拒绝', () => {
    expect(checkConnectConfig(rocket({ consumerGroup: 42 }))).toContain('消费组');
    expect(checkConnectConfig(rocket({ consumerGroup: 'g\nroup' }))).toContain('控制字符');
  });
});

describe('checkBindingParams（绑定参数）', () => {
  it('合法通过；任一项超长拒绝', () => {
    expect(checkBindingParams('ex', 'q', 'rk')).toBeNull();
    expect(checkBindingParams('x'.repeat(256), 'q', 'rk')).toContain('交换机名称');
    expect(checkBindingParams('ex', 'x'.repeat(256), 'rk')).toContain('队列名称');
    expect(checkBindingParams('ex', 'q', 'x'.repeat(256))).toContain('路由键');
  });
});

describe('checkConnectConfig：Kafka SASL 机制白名单', () => {
  const kafka = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...validConfig(),
    kind: 'kafka',
    port: 9092,
    saslMechanism: 'plain',
    ...extra
  });

  it('三种白名单机制通过；未设置也通过（旧配置回退 plain）', () => {
    expect(checkConnectConfig(kafka())).toBeNull();
    expect(checkConnectConfig(kafka({ saslMechanism: 'scram-sha-256' }))).toBeNull();
    expect(checkConnectConfig(kafka({ saslMechanism: 'scram-sha-512' }))).toBeNull();
    expect(checkConnectConfig(kafka({ saslMechanism: undefined }))).toBeNull();
    expect(checkConnectConfig(kafka({ saslMechanism: null }))).toBeNull();
  });

  it('白名单外的机制拒绝（大小写敏感 / 未知算法均不放行）', () => {
    expect(checkConnectConfig(kafka({ saslMechanism: 'SCRAM-SHA-256' }))).toBe(
      '不支持的 SASL 机制：SCRAM-SHA-256'
    );
    expect(checkConnectConfig(kafka({ saslMechanism: 'gssapi' }))).toBe(
      '不支持的 SASL 机制：gssapi'
    );
    expect(checkConnectConfig(kafka({ saslMechanism: 256 }))).toBe('不支持的 SASL 机制：256');
  });

  it('非 kafka 类型不校验该字段（字段仅对 Kafka 生效，其余类型忽略）', () => {
    expect(checkConnectConfig({ ...validConfig(), saslMechanism: 'gssapi' })).toBeNull();
  });
});

describe('checkConnectConfig：TLS 扩展字段', () => {
  it('RabbitMQ / Kafka 均校验；完整合法组合通过', () => {
    for (const kind of ['rabbitmq', 'kafka'] as const) {
      expect(
        checkConnectConfig({
          ...validConfig(),
          kind,
          ssl: true,
          tlsMode: 'verify',
          tlsCa: 'enc:CA==',
          tlsClientCert: 'enc:CERT==',
          tlsClientKey: 'enc:KEY=='
        })
      ).toBeNull();
    }
  });

  it('ActiveMQ 的 ssl:true 被显式拒绝（STOMP 驱动未接入 TLS，收了参数就是误导）', () => {
    expect(checkConnectConfig({ ...validConfig(), kind: 'activemq', ssl: true })).toContain(
      'ActiveMQ 暂不支持 STOMP TLS'
    );
    // ssl:false 是旧配置的无害残留，不应因此拒收整条连接
    expect(checkConnectConfig({ ...validConfig(), kind: 'activemq', ssl: false })).toBeNull();
  });

  it('策略白名单 + PEM 类型 / 长度校验（与 db 侧共用同一份实现）', () => {
    const cfg = (extra: Record<string, unknown>): Record<string, unknown> => ({
      ...validConfig(),
      ssl: true,
      ...extra
    });
    expect(checkConnectConfig(cfg({ tlsMode: 'strict' }))).toBe('不支持的 TLS 校验策略：strict');
    expect(checkConnectConfig(cfg({ tlsCa: 42 }))).toBe('CA 证书类型不合法');
    expect(checkConnectConfig(cfg({ tlsClientCert: 42 }))).toBe('客户端证书类型不合法');
    expect(checkConnectConfig(cfg({ tlsClientKey: 42 }))).toBe('客户端私钥类型不合法');
    expect(checkConnectConfig(cfg({ tlsCa: 'x'.repeat(200_000) }))).toBe('CA 证书内容过长');
  });

  it('未启用 SSL 也校验结构（入口拦截，与是否生效无关）', () => {
    expect(checkConnectConfig({ ...validConfig(), ssl: false, tlsMode: 'nope' })).toBe(
      '不支持的 TLS 校验策略：nope'
    );
  });
});

describe('checkKafkaTopicName（Kafka 主题名）', () => {
  it('合法主题名通过', () => {
    expect(checkKafkaTopicName('order.events')).toBeNull();
    expect(checkKafkaTopicName('a_b-c.d')).toBeNull();
    expect(checkKafkaTopicName('a'.repeat(249))).toBeNull();
  });

  it('类型 / 空值 / 超长 / 字符集 / "." ".." 拒绝', () => {
    expect(checkKafkaTopicName(42)).toContain('类型不合法');
    expect(checkKafkaTopicName('')).toContain('不能为空');
    expect(checkKafkaTopicName('   ')).toContain('不能为空');
    expect(checkKafkaTopicName('a'.repeat(250))).toContain('不能超过');
    expect(checkKafkaTopicName('bad topic')).toContain('仅允许');
    expect(checkKafkaTopicName('bad/slash')).toContain('仅允许');
    expect(checkKafkaTopicName('.')).toContain('仅允许');
    expect(checkKafkaTopicName('..')).toContain('仅允许');
  });
});

describe('checkConsumerGroupId（消费组 id）', () => {
  it('合法（含空格 / 中文等可打印字符）通过', () => {
    expect(checkConsumerGroupId('my-group')).toBeNull();
    expect(checkConsumerGroupId('order consumer')).toBeNull();
    expect(checkConsumerGroupId('消费组-1')).toBeNull();
    expect(checkConsumerGroupId('a'.repeat(253))).toBeNull();
  });

  it('类型 / 空值 / 超长 / 控制字符拒绝', () => {
    expect(checkConsumerGroupId(42)).toContain('类型不合法');
    expect(checkConsumerGroupId('')).toContain('不能为空');
    expect(checkConsumerGroupId('   ')).toContain('不能为空');
    expect(checkConsumerGroupId('a'.repeat(254))).toContain('超长');
    expect(checkConsumerGroupId('bad\u0000group')).toContain('控制字符');
    expect(checkConsumerGroupId('bad\ngroup')).toContain('控制字符');
  });
});

describe('checkOffsetResetMode（位点重置模式白名单）', () => {
  it('earliest / latest / offset 通过', () => {
    expect(checkOffsetResetMode('earliest')).toBeNull();
    expect(checkOffsetResetMode('latest')).toBeNull();
    expect(checkOffsetResetMode('offset')).toBeNull();
  });

  it('白名单外的模式 / 非字符串拒绝', () => {
    expect(checkOffsetResetMode('beginning')).toContain('不支持');
    expect(checkOffsetResetMode('')).toContain('不支持');
    expect(checkOffsetResetMode(0)).toContain('不支持');
    expect(checkOffsetResetMode(undefined)).toContain('不支持');
  });
});

describe('checkResetOffset（重置位点）', () => {
  it('非负整数通过', () => {
    expect(checkResetOffset(0)).toBeNull();
    expect(checkResetOffset(1000)).toBeNull();
  });

  it('负数 / 小数 / 非数字 / NaN / 超范围拒绝', () => {
    expect(checkResetOffset(-1)).toContain('负数');
    expect(checkResetOffset(1.5)).toContain('整数');
    expect(checkResetOffset('100')).toContain('数字');
    expect(checkResetOffset(NaN)).toContain('数字');
    expect(checkResetOffset(undefined)).toContain('数字');
    expect(checkResetOffset(Number.MAX_SAFE_INTEGER + 2)).toContain('超出范围');
  });
});
