// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clampReqPanelHeight,
  getReqPanelHeight,
  REQ_PANEL_DEFAULT,
  REQ_PANEL_MIN,
  setReqPanelHeight,
  subscribeReqPanelHeight
} from './reqPanelHeight';

describe('reqPanelHeight store', () => {
  beforeEach(() => {
    setReqPanelHeight(REQ_PANEL_DEFAULT);
  });

  it('夹在最小高度与容器上限之间', () => {
    expect(clampReqPanelHeight(10, 300)).toBe(REQ_PANEL_MIN);
    expect(clampReqPanelHeight(160, 300)).toBe(160);
    expect(clampReqPanelHeight(999, 300)).toBe(300);
  });

  it('提交时通知订阅者并写入 localStorage', () => {
    let called = 0;
    const unsubscribe = subscribeReqPanelHeight(() => {
      called++;
    });
    setReqPanelHeight(320);
    expect(getReqPanelHeight()).toBe(320);
    expect(called).toBe(1);
    expect(localStorage.getItem('yolen.api.reqPanelHeight')).toBe('320');
    unsubscribe();
  });

  it('低于最小高度时被抬到下限，重复提交同值不通知', () => {
    let called = 0;
    const unsubscribe = subscribeReqPanelHeight(() => {
      called++;
    });
    setReqPanelHeight(10);
    expect(getReqPanelHeight()).toBe(REQ_PANEL_MIN);
    expect(called).toBe(1);
    setReqPanelHeight(REQ_PANEL_MIN);
    expect(called).toBe(1);
    unsubscribe();
  });
});
