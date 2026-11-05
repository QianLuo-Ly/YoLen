import { describe, expect, it, vi } from 'vitest';

// util.ts 顶部 import electron（safeStorage）并经 lifecycle 间接依赖 app/webContents，
// 单测环境无 Electron 运行时，用 stub 隔离，仅测纯逻辑（safeString / friendlyMqError / withMqTimeout / resolveSecret 前缀分支）
vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  app: { on: () => undefined },
  webContents: { getAllWebContents: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: () => {
      throw new Error('stub：单测不执行真实解密');
    }
  }
}));

import {
  friendlyMqError,
  friendlyMqOperateError,
  registerConnectionKind,
  resolveSecret,
  safeString,
  unregisterConnectionKind,
  withMqTimeout
} from './util';

describe('safeString（错误信息提取）', () => {
  it('null / undefined → undefined', () => {
    expect(safeString(null)).toBeUndefined();
    expect(safeString(undefined)).toBeUndefined();
  });

  it('Error 取 message（不带类名）/ 普通值 → 字符串', () => {
    expect(safeString(new Error('boom'))).toBe('boom');
    expect(safeString(42)).toBe('42');
  });
});

describe('friendlyMqError（错误人性化映射）', () => {
  it('连接拒绝 → 中文可操作提示', () => {
    expect(friendlyMqError(new Error('connect ECONNREFUSED 127.0.0.1:5672'))).toContain(
      '连接被拒绝'
    );
  });

  it('超时按阶段区分文案', () => {
    expect(friendlyMqError('connect ETIMEDOUT', 'rabbitmq', 'connect')).toContain('连接超时');
    expect(friendlyMqError('Operation timed out', 'rabbitmq', 'operate')).toContain('操作超时');
  });

  it('认证失败：Kafka 给 SASL 提示，其余给默认账号提示', () => {
    expect(friendlyMqError('Access refused: login was refused', 'rabbitmq')).toContain('认证失败');
    expect(friendlyMqError('SASL Authentication failed', 'kafka')).toContain('PLAINTEXT');
  });

  it('未匹配错误：保留原始信息兜底（比空提示更有排查价值）', () => {
    expect(friendlyMqError('some unknown driver error')).toBe('some unknown driver error');
    expect(friendlyMqError(undefined)).toBe('操作失败');
  });

  it('RocketMQ gRPC 状态码映射（仅 rocketmq 生效，不误伤其他类型）', () => {
    expect(friendlyMqError('12 UNIMPLEMENTED: ...', 'rocketmq')).toContain('5.x proxy');
    expect(friendlyMqError('14 UNAVAILABLE: ...', 'rocketmq')).toContain('UNAVAILABLE');
    expect(friendlyMqError('PERMISSION_DENIED', 'rocketmq')).toContain('AccessKey');
    expect(friendlyMqError('topic not exist', 'rocketmq')).toContain('主题不存在');
    // DEADLINE_EXCEEDED：通用超时匹配接不住（文本不含 "timeout"），须单独映射
    expect(friendlyMqError('4 DEADLINE_EXCEEDED: deadline exceeded', 'rocketmq')).toContain(
      '请求超时'
    );
    // 相同关键词出现在其他类型错误中：不命中 gRPC 映射（permission denied 走通用认证提示）
    expect(friendlyMqError('permission denied for user', 'rabbitmq')).not.toContain('AccessKey');
  });

  it('RocketMQ 环境缺口映射：消费组不存在 / 主题不支持定时消息（实测 5.5.0 结论）', () => {
    expect(friendlyMqError('telemetryCommand failed. group not found: g1', 'rocketmq')).toContain(
      '消费组不存在'
    );
    expect(
      friendlyMqError('message type not match with topic accept message types', 'rocketmq')
    ).toContain('定时消息');
  });

  it('friendlyMqOperateError：按登记的 kind 映射，未登记透传原始信息', () => {
    registerConnectionKind('t1', 'rocketmq');
    try {
      expect(friendlyMqOperateError('t1', new Error('7 PERMISSION_DENIED: ...'))).toContain(
        'AccessKey'
      );
      expect(friendlyMqOperateError('t1', new Error('something blew up'))).toBe(
        'something blew up'
      );
    } finally {
      unregisterConnectionKind('t1');
    }
    // 未登记（断开后调用）：不再吃 rocketmq 映射，避免给已断开连接错误引导
    expect(friendlyMqOperateError('t1', new Error('7 PERMISSION_DENIED: ...'))).toBe(
      '7 PERMISSION_DENIED: ...'
    );
  });
});

describe('withMqTimeout（超时兜底）', () => {
  it('任务在限时内完成：返回结果', async () => {
    await expect(withMqTimeout(() => Promise.resolve('ok'), '超时')).resolves.toBe('ok');
  });

  it('任务超时：拒绝并给兜底错误', async () => {
    vi.useFakeTimers();
    try {
      const pending = withMqTimeout(() => new Promise<void>(() => {}), '兜底错误信息');
      const assertion = expect(pending).rejects.toThrow('兜底错误信息');
      // 推进过 MQ_OP_TIMEOUT_MS（10s）触发超时分支
      await vi.advanceTimersByTimeAsync(10_001);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('任务抛错：透传原始错误', async () => {
    await expect(
      withMqTimeout(() => Promise.reject(new Error('原始错误')), '超时')
    ).rejects.toThrow('原始错误');
  });
});

describe('resolveSecret（凭据解析）', () => {
  it('非 enc: 前缀：原样返回（明文场景）', () => {
    expect(resolveSecret('plain-pass')).toBe('plain-pass');
    expect(resolveSecret('')).toBe('');
  });

  it('enc: 密文超长：拒绝解密（防异常/恶意超大输入进内存）', () => {
    const huge = `enc:${'A'.repeat(1_400_001)}`;
    expect(() => resolveSecret(huge)).toThrow('密文过长');
  });
});
