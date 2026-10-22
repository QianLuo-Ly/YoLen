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

import { friendlyMqError, resolveSecret, safeString, withMqTimeout } from './util';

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
