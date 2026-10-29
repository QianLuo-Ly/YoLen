import { describe, expect, it, vi } from 'vitest';

// rocketmq.ts 经 util.ts 顶部依赖 electron / lifecycle，单测环境 stub 隔离（同 util.test.ts），
// 仅测纯函数：messageViewToMqMessage / splitTagHeader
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

import { messageViewToMqMessage, splitTagHeader } from './rocketmq';

describe('splitTagHeader（发送 headers 拆分）', () => {
  it('undefined / 空 → 无 tag 无属性', () => {
    expect(splitTagHeader(undefined)).toEqual({});
    expect(splitTagHeader({})).toEqual({ tag: undefined, properties: undefined });
  });

  it('tag 键提取为消息 Tag（不区分大小写），其余进入 properties', () => {
    const { tag, properties } = splitTagHeader({
      TAG: 'order-create',
      priority: 'high',
      source: 'yolen'
    });
    expect(tag).toBe('order-create');
    expect(properties?.get('priority')).toBe('high');
    expect(properties?.get('source')).toBe('yolen');
    expect(properties?.has('TAG')).toBe(false);
  });

  it('纯属性（无 tag）时 tag 为 undefined', () => {
    const { tag, properties } = splitTagHeader({ priority: 'high' });
    expect(tag).toBeUndefined();
    expect(properties?.size).toBe(1);
  });

  it('仅 tag 时 properties 为 undefined（不发送空 Map）', () => {
    const { tag, properties } = splitTagHeader({ tag: 'demo' });
    expect(tag).toBe('demo');
    expect(properties).toBeUndefined();
  });

  it('多个 tag 键取最后一个', () => {
    expect(splitTagHeader({ tag: 'a', TAG: 'b' }).tag).toBe('b');
  });
});

describe('messageViewToMqMessage（MessageView 映射）', () => {
  const base = {
    messageId: 'msg-001',
    body: Buffer.from('{"a":1}', 'utf8'),
    keys: ['order-1'],
    bornTimestamp: new Date(1_700_000_000_000),
    decodeTimestamp: new Date(1_700_000_001_000),
    properties: new Map<string, string>([
      ['TRACE_ID', 'abc'],
      ['tag', 'redundant'] // 服务端把 tag 冗余进 properties：不重复展示
    ])
  };

  it('id / body / key / timestamp 映射；JSON 自动探测', () => {
    const msg = messageViewToMqMessage(base);
    expect(msg.id).toBe('msg-001');
    expect(msg.body).toBe('{"a":1}');
    expect(msg.format).toBe('json');
    expect(msg.key).toBe('order-1');
    expect(msg.timestamp).toBe(1_700_000_000_000);
  });

  it('tag 透出为保留头 TAG；properties 冗余 tag 不重复', () => {
    const msg = messageViewToMqMessage({ ...base, tag: 'order-create' });
    expect(msg.headers?.['TAG']).toBe('order-create');
    expect(msg.headers?.['TRACE_ID']).toBe('abc');
    expect(Object.keys(msg.headers ?? {}).filter((k) => k.toLowerCase() === 'tag')).toHaveLength(1);
  });

  it('无 tag / 无 keys / 无属性时对应字段缺省', () => {
    const msg = messageViewToMqMessage({
      messageId: 'm2',
      body: Buffer.from('plain', 'utf8'),
      keys: [],
      decodeTimestamp: new Date(1_000),
      properties: new Map()
    });
    expect(msg.key).toBeUndefined();
    expect(msg.headers).toBeUndefined();
    expect(msg.format).toBe('text');
    // bornTimestamp 缺省回退 decodeTimestamp
    expect(msg.timestamp).toBe(1_000);
  });

  it('keys 多值合并为逗号分隔', () => {
    const msg = messageViewToMqMessage({ ...base, keys: ['a', 'b'] });
    expect(msg.key).toBe('a,b');
  });
});
