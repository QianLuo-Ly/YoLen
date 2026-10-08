import { describe, expect, it } from 'vitest';
import {
  MAX_EXPORT_ENTRIES,
  collectPlaintextSecretPaths,
  exportFileName,
  validateExportBundle
} from './configValidate';

/** 造一个合法导出包，测试里按需覆盖单个字段 */
function bundle(data: Record<string, unknown> = { 'db.connections': [] }): Record<string, unknown> {
  return {
    format: 'yolen-config',
    version: 1,
    exportedAt: Date.UTC(2026, 9, 8, 6, 30),
    appVersion: '1.0.0',
    data
  };
}

describe('validateExportBundle', () => {
  it('接受合法导出包', () => {
    expect(validateExportBundle(bundle())).toBeNull();
  });

  it('拒绝非对象（null / 数组 / 字符串 / undefined）', () => {
    for (const value of [null, undefined, [], 'x', 42]) {
      expect(validateExportBundle(value)).not.toBeNull();
    }
  });

  it('拒绝缺少格式标识或版本不匹配的 JSON（防把无关 JSON 当配置包）', () => {
    expect(validateExportBundle({ ...bundle(), format: 'postman' })).toBe('导出数据缺少格式标识');
    expect(validateExportBundle({ ...bundle(), version: 2 })).toBe('不支持的导出版本');
  });

  it('拒绝非法导出时间与应用版本号', () => {
    expect(validateExportBundle({ ...bundle(), exportedAt: 'now' })).toBe('导出时间不合法');
    expect(validateExportBundle({ ...bundle(), exportedAt: Number.NaN })).toBe('导出时间不合法');
    expect(validateExportBundle({ ...bundle(), appVersion: 7 })).toBe('应用版本号不合法');
  });

  it('拒绝空的 / 非对象的 data', () => {
    expect(validateExportBundle({ ...bundle(), data: [] })).toBe('导出数据内容不合法');
    expect(validateExportBundle({ ...bundle(), data: undefined })).toBe('导出数据内容不合法');
    expect(validateExportBundle({ ...bundle({}) })).toBe('没有可导出的配置');
  });

  it('条目数超上限即拒绝（防被攻陷渲染层灌入超大数据）', () => {
    const big: Record<string, unknown> = {};
    for (let i = 0; i <= MAX_EXPORT_ENTRIES; i += 1) big[`k${i}`] = 1;
    expect(validateExportBundle(bundle(big))).toContain('导出条目过多');
  });

  it('含无法序列化的值（循环引用）时拒绝，而不是拖到写盘才抛', () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(validateExportBundle(bundle({ bad: cyc }))).toContain('无法序列化');
  });

  it('拒绝超长键名', () => {
    expect(validateExportBundle(bundle({ ['k'.repeat(513)]: 1 }))).toBe('导出条目键名过长');
  });
});

describe('collectPlaintextSecretPaths', () => {
  it('找出嵌套结构里的明文凭据，给出可定位的路径', () => {
    const data = {
      'db.connections': [
        { name: '生产库', password: 'plain-text-pw', host: 'db.internal' },
        { name: '测试库', password: 'enc:AQAAAN...' }
      ]
    };
    expect(collectPlaintextSecretPaths(data)).toEqual(['db.connections[0].password']);
  });

  it('密文（enc: 前缀）与空值不算泄漏', () => {
    expect(collectPlaintextSecretPaths({ a: { password: 'enc:abc' }, b: { password: '' } })).toEqual(
      []
    );
  });

  it('识别驼峰与下划线写法的常见凭据字段名', () => {
    const paths = collectPlaintextSecretPaths({
      ssh: { privateKey: 'PRIVATE KEY', passphrase: 'pw', authType: 'privateKey' },
      api: { apiKey: 'k', api_key: 'k2', token: 't', accessToken: 'at' }
    });
    expect(paths).toEqual([
      'ssh.privateKey',
      'ssh.passphrase',
      'api.apiKey',
      'api.api_key',
      'api.token',
      'api.accessToken'
    ]);
  });

  it('不误伤普通字段（host / user / authType / 任意含 password 子串的名字）', () => {
    expect(
      collectPlaintextSecretPaths({
        host: 'db.internal',
        user: 'root',
        authType: 'password',
        passwordHint: '提示语',
        tokenizer: 'x'
      })
    ).toEqual([]);
  });

  it('命中数量达到上限即停止（避免超大配置里疯狂收集路径）', () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 50; i += 1) many[`s${i}`] = { password: `pw${i}` };
    expect(collectPlaintextSecretPaths(many, 3)).toHaveLength(3);
  });

  it('深层嵌套受深度上限保护，不无限递归', () => {
    let node: Record<string, unknown> = { password: 'deep' };
    for (let i = 0; i < 20; i += 1) node = { nested: node };
    expect(collectPlaintextSecretPaths(node)).toEqual([]);
  });
});

describe('exportFileName', () => {
  it('按本地时间生成带年月日时分的时间戳文件名', () => {
    expect(exportFileName(new Date(2026, 9, 8, 14, 30))).toBe('yolen-config-20261008-1430.json');
  });

  it('个位数月/日/时/分补零，保证文件名可排序', () => {
    expect(exportFileName(new Date(2026, 0, 5, 3, 7))).toBe('yolen-config-20260105-0307.json');
  });
});
