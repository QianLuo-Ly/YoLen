import { describe, expect, it } from 'vitest';
import { charsetFromContentType, decodeResponseText } from './bodyEncoding';

describe('charsetFromContentType', () => {
  it('标准写法 / 大小写 / 引号 / 多参数都能取出', () => {
    expect(charsetFromContentType('text/html; charset=gbk')).toBe('gbk');
    expect(charsetFromContentType('text/html; CHARSET="GB18030"')).toBe('GB18030');
    expect(charsetFromContentType('application/json; charset=utf-8; boundary=x')).toBe('utf-8');
    expect(charsetFromContentType('text/plain;charset = gb2312')).toBe('gb2312');
  });
  it('无 charset / 无头 → null', () => {
    expect(charsetFromContentType('application/json')).toBeNull();
    expect(charsetFromContentType(null)).toBeNull();
    expect(charsetFromContentType(undefined)).toBeNull();
  });
});

describe('decodeResponseText', () => {
  // 「姓名,年龄」的 GBK 字节（姓名=D0D5 C3FB，年龄=C4EA C1E4）
  const gbkBytes = new Uint8Array([0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xc4, 0xea, 0xc1, 0xe4]);
  const utf8Bytes = new Uint8Array(Buffer.from('姓名', 'utf8'));

  it('声明 gbk / gb18030 / gb2312 → 按该字符集解码', () => {
    expect(decodeResponseText(gbkBytes, 'text/html; charset=gbk')).toBe('姓名,年龄');
    expect(decodeResponseText(gbkBytes, 'text/html; charset=gb18030')).toBe('姓名,年龄');
    expect(decodeResponseText(gbkBytes, 'text/html; charset=gb2312')).toBe('姓名,年龄');
  });

  it('无声明 / utf-8 别名 → 按 UTF-8', () => {
    expect(decodeResponseText(utf8Bytes, null)).toBe('姓名');
    expect(decodeResponseText(utf8Bytes, 'application/json')).toBe('姓名');
    expect(decodeResponseText(utf8Bytes, 'text/plain; charset=UTF8')).toBe('姓名');
  });

  it('未知标签不抛错，回退 UTF-8', () => {
    expect(decodeResponseText(utf8Bytes, 'text/plain; charset=not-a-real-charset')).toBe('姓名');
  });

  it('非文本响应保持原行为（UTF-8 解码）', () => {
    expect(decodeResponseText(new Uint8Array([0x41, 0x42]), 'image/png')).toBe('AB');
  });
});
