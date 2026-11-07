import { describe, expect, it } from 'vitest';
import { isUpdateAvailable } from './versionCheck';

/**
 * 驱动更新判定（纯函数）：
 * 未安装 / 版本非法一律判「不可更新」（宁可不提示不误报），仅 installed < latestInRange 为真。
 */
describe('isUpdateAvailable', () => {
  it('未安装（installed=null）返回 false', () => {
    expect(isUpdateAvailable(null, '3.25.0')).toBe(false);
  });

  it('元数据缺失（latestInRange=null）返回 false', () => {
    expect(isUpdateAvailable('3.23.2', null)).toBe(false);
  });

  it('已安装版本落后于范围内最新 → true', () => {
    expect(isUpdateAvailable('3.23.2', '3.25.0')).toBe(true);
  });

  it('已安装版本等于最新 → false', () => {
    expect(isUpdateAvailable('3.25.0', '3.25.0')).toBe(false);
  });

  it('已安装版本高于范围内最新（registry 范围回退）→ false，不降级', () => {
    expect(isUpdateAvailable('3.26.0', '3.25.0')).toBe(false);
  });

  it('跨大版本落后也返回 true（是否提供由 registry ^ 范围决定，本函数只比大小）', () => {
    expect(isUpdateAvailable('2.9.9', '3.1.0')).toBe(true);
  });

  it('版本号非法（磁盘 package.json 损坏）→ false，不抛异常', () => {
    expect(isUpdateAvailable('garbage', '3.25.0')).toBe(false);
    expect(isUpdateAvailable('3.23.2', 'not-a-version')).toBe(false);
    expect(isUpdateAvailable('', '3.25.0')).toBe(false);
  });

  it('prerelease 版本可比较', () => {
    expect(isUpdateAvailable('3.23.2-beta.1', '3.25.0')).toBe(true);
  });
});
