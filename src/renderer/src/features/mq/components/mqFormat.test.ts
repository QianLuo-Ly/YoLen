import { describe, expect, it } from 'vitest';
import { formatMessageBody } from './mqFormat';

describe('formatMessageBody（消息体展示格式化）', () => {
  it('format=json 且体为合法 JSON：格式化缩进并标记 isJson', () => {
    const r = formatMessageBody('{"a":1,"b":[1,2]}', 'json');
    expect(r.isJson).toBe(true);
    expect(r.content).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}');
  });

  it('format=json 但体非 JSON：回退原文本且不标记 JSON', () => {
    const r = formatMessageBody('hello world', 'json');
    expect(r.isJson).toBe(false);
    expect(r.content).toBe('hello world');
  });

  it('format=text：原样返回', () => {
    const r = formatMessageBody('plain', 'text');
    expect(r.isJson).toBe(false);
    expect(r.content).toBe('plain');
  });

  it('源消息本身是格式化 JSON：仍判定为 JSON（content 不变但加样式）', () => {
    const r = formatMessageBody('{\n  "a": 1\n}', 'json');
    expect(r.isJson).toBe(true);
    expect(r.content).toBe('{\n  "a": 1\n}');
  });

  it('空字符串：文本处理，不崩溃', () => {
    const r = formatMessageBody('', 'json');
    expect(r.isJson).toBe(false);
    expect(r.content).toBe('');
  });
});
