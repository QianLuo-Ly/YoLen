import { describe, expect, it } from 'vitest';
import {
  UPDATE_OVERLAY_FLAG,
  buildUpdateOverlayArgs,
  isUpdateOverlayLaunch,
  parseUpdateOverlayArgs
} from './updateOverlayArgs';

describe('updateOverlayArgs', () => {
  it('标记存在才判为覆盖窗口实例', () => {
    expect(isUpdateOverlayLaunch([UPDATE_OVERLAY_FLAG])).toBe(true);
    expect(isUpdateOverlayLaunch([UPDATE_OVERLAY_FLAG, '--yolen-update-pid=42'])).toBe(true);
    expect(isUpdateOverlayLaunch(['--yolen-update-pid=42'])).toBe(false);
    expect(isUpdateOverlayLaunch([])).toBe(false);
  });

  it('构造 → 解析往返一致', () => {
    const args = buildUpdateOverlayArgs(4321, '1.10.4');
    expect(parseUpdateOverlayArgs(args)).toEqual({ pid: 4321, version: '1.10.4' });
  });

  it('pid 未知时省略 pid 参数（窗口走兜底时限），版本仍可展示', () => {
    const args = buildUpdateOverlayArgs(null, '1.10.4');
    expect(args).not.toContain('--yolen-update-pid=0');
    expect(parseUpdateOverlayArgs(args)).toEqual({ pid: null, version: '1.10.4' });
  });

  it('缺失或非法 pid 回退 null（不把 0 / 负数 / 非数字当 pid）', () => {
    expect(parseUpdateOverlayArgs([UPDATE_OVERLAY_FLAG]).pid).toBeNull();
    expect(parseUpdateOverlayArgs(['--yolen-update-pid=0']).pid).toBeNull();
    expect(parseUpdateOverlayArgs(['--yolen-update-pid=-3']).pid).toBeNull();
    expect(parseUpdateOverlayArgs(['--yolen-update-pid=abc']).pid).toBeNull();
    expect(parseUpdateOverlayArgs(['--yolen-update-pid=12.5']).pid).toBeNull();
  });

  it('版本号缺失返回空串，超长截断（只用于展示，不能撑爆窗口文字）', () => {
    expect(parseUpdateOverlayArgs([UPDATE_OVERLAY_FLAG]).version).toBe('');
    const long = parseUpdateOverlayArgs([`--yolen-update-version=${'9'.repeat(100)}`]).version;
    expect(long.length).toBe(32);
  });

  it('忽略其它参数（Electron / Chromium 自带开关共存）', () => {
    const parsed = parseUpdateOverlayArgs([
      'C:\\Program Files\\YoLen\\YoLen.exe',
      '--no-sandbox',
      UPDATE_OVERLAY_FLAG,
      '--yolen-update-pid=77',
      '--yolen-update-version=2.0.0'
    ]);
    expect(parsed).toEqual({ pid: 77, version: '2.0.0' });
  });
});
