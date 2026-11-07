import { describe, expect, it } from 'vitest';
import { classifyDriverError } from './driverErrors';

/** 构造带 cause 的 fetch 失败（Node 原生 fetch 的真实形状） */
function fetchFailed(causeCode: string): Error {
  const error = new Error('fetch failed');
  (error as { cause?: unknown }).cause = Object.assign(new Error(causeCode), { code: causeCode });
  return error;
}

describe('classifyDriverError', () => {
  it('裸 fetch failed 归网络类，文案给短句而非英文原文', () => {
    const info = classifyDriverError(fetchFailed('ENOTFOUND'));
    expect(info.kind).toBe('network');
    expect(info.message).toBe('无法连接 npm 源');
    // 原始错误保留在 detail（悬浮查看），且带上 cause 里的真实原因
    expect(info.detail).toContain('fetch failed');
    expect(info.detail).toContain('ENOTFOUND');
  });

  it('超时 / 连接被重置 / 代理故障都归网络类', () => {
    for (const message of [
      'The operation was aborted due to timeout',
      'read ECONNRESET',
      'Proxy connection failed'
    ]) {
      expect(classifyDriverError(new Error(message)).kind).toBe('network');
    }
  });

  it('范围里没有可用版本：短句「源中无匹配版本」', () => {
    const info = classifyDriverError(
      new Error('官方 npm 源中未找到满足版本范围 ^9.9.9 的 mysql2')
    );
    expect(info.kind).toBe('other');
    expect(info.message).toBe('源中无匹配版本');
  });

  it('其它错误统一「检查失败」，detail 保留原文', () => {
    const info = classifyDriverError(new Error('Unexpected token < in JSON at position 0'));
    expect(info.kind).toBe('other');
    expect(info.message).toBe('检查失败');
    expect(info.detail).toContain('Unexpected token');
  });

  it('非 Error 入参也能归类，detail 有长度上限', () => {
    expect(classifyDriverError('boom').message).toBe('检查失败');
    const long = classifyDriverError(new Error('x'.repeat(1000)));
    expect(long.detail.length).toBe(300);
  });
});
