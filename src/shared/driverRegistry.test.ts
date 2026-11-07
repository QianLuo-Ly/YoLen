import { describe, expect, it } from 'vitest';
import {
  MIRROR_REGISTRY,
  OFFICIAL_REGISTRY,
  registryHostOf,
  registryLabelOf,
  registryPresetOf,
  registryUrlOf
} from './driverRegistry';

describe('registryUrlOf', () => {
  it('预设值映射到对应源', () => {
    expect(registryUrlOf('official')).toBe(OFFICIAL_REGISTRY);
    expect(registryUrlOf('mirror')).toBe(MIRROR_REGISTRY);
  });

  it('缺失 / 非法值回落官方源（不让坏配置把安装卡死）', () => {
    expect(registryUrlOf(undefined)).toBe(OFFICIAL_REGISTRY);
    expect(registryUrlOf(null)).toBe(OFFICIAL_REGISTRY);
    expect(registryUrlOf('')).toBe(OFFICIAL_REGISTRY);
    expect(registryUrlOf('npmjs')).toBe(OFFICIAL_REGISTRY);
    expect(registryUrlOf(42)).toBe(OFFICIAL_REGISTRY);
  });

  it('拒绝明文 http（防中间人替换驱动包）', () => {
    expect(registryUrlOf('http://registry.npmjs.org')).toBe(OFFICIAL_REGISTRY);
    expect(registryUrlOf('ftp://mirror.local')).toBe(OFFICIAL_REGISTRY);
  });

  it('完整 https URL 原样使用，去掉尾斜杠（内网自建源）', () => {
    expect(registryUrlOf('https://npm.corp.local')).toBe('https://npm.corp.local');
    expect(registryUrlOf('https://npm.corp.local/')).toBe('https://npm.corp.local');
    expect(registryUrlOf('  https://npm.corp.local/registry/  ')).toBe(
      'https://npm.corp.local/registry'
    );
  });
});

describe('registryPresetOf / registryHostOf / registryLabelOf', () => {
  it('识别预设与自建源', () => {
    expect(registryPresetOf(OFFICIAL_REGISTRY)).toBe('official');
    expect(registryPresetOf(`${MIRROR_REGISTRY}/`)).toBe('mirror');
    expect(registryPresetOf('https://npm.corp.local')).toBe('custom');
  });

  it('展示用主机名', () => {
    expect(registryHostOf(OFFICIAL_REGISTRY)).toBe('registry.npmjs.org');
    expect(registryHostOf(MIRROR_REGISTRY)).toBe('registry.npmmirror.com');
    // 非法 URL 原样返回（只用于展示，不参与请求）
    expect(registryHostOf('not-a-url')).toBe('not-a-url');
  });

  it('中文短名', () => {
    expect(registryLabelOf(OFFICIAL_REGISTRY)).toBe('官方源');
    expect(registryLabelOf(MIRROR_REGISTRY)).toBe('国内镜像');
    expect(registryLabelOf('https://npm.corp.local')).toBe('自建源');
  });
});
