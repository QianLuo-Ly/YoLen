import { describe, expect, it } from 'vitest';
import {
  decodeIpcErrorMessage,
  encodeIpcError,
  getIpcErrorCode,
  IpcError
} from './ipcError';

describe('ipcError 信封编解码', () => {
  it('round-trip：编码后可完整解码回 code + message', () => {
    const encoded = encodeIpcError('timeout', 'SSH 连接超时');
    expect(decodeIpcErrorMessage(encoded)).toEqual({
      code: 'timeout',
      message: 'SSH 连接超时'
    });
  });

  it('message 含特殊字符（引号/换行/标记前缀）不破坏解码', () => {
    const tricky = '失败："abc"\n第二行 __yolen-ipc-error__: 伪装';
    const decoded = decodeIpcErrorMessage(encodeIpcError('busy', tricky));
    expect(decoded?.message).toBe(tricky);
    expect(decoded?.code).toBe('busy');
  });

  it('非信封文本返回 null（普通错误原样透传）', () => {
    expect(decodeIpcErrorMessage('连接被拒绝')).toBeNull();
    expect(decodeIpcErrorMessage('')).toBeNull();
  });

  it('信封后内容损坏（非法 JSON / 结构不符 / 未知 code）返回 null，不抛错', () => {
    const marker = '__yolen-ipc-error__:';
    expect(decodeIpcErrorMessage(marker + 'not-json')).toBeNull();
    expect(decodeIpcErrorMessage(marker + JSON.stringify(['timeout']))).toBeNull();
    expect(decodeIpcErrorMessage(marker + JSON.stringify(['nope', 'msg']))).toBeNull();
    expect(decodeIpcErrorMessage(marker + JSON.stringify(['timeout', 123]))).toBeNull();
    expect(decodeIpcErrorMessage(marker + JSON.stringify({ code: 'timeout' }))).toBeNull();
  });

  it('伪造前缀但 JSON 内嵌套标记不影响：只解码最外层一次', () => {
    const inner = encodeIpcError('internal', '内层');
    const decoded = decodeIpcErrorMessage(encodeIpcError('busy', inner));
    // 外层 code/message 原样取出：内层信封作为文本保留，由上层文案展示，不会被二次解释
    expect(decoded?.code).toBe('busy');
    expect(decoded?.message).toBe(inner);
  });
});

describe('IpcError 与 getIpcErrorCode', () => {
  it('IpcError 携带 code，是 Error 实例', () => {
    const e = new IpcError('cancelled', '已取消');
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('cancelled');
    expect(e.message).toBe('已取消');
    expect(getIpcErrorCode(e)).toBe('cancelled');
  });

  it('普通 Error / 非错误值 / 无 code → undefined（渲染层按通用失败处理）', () => {
    expect(getIpcErrorCode(new Error('普通错误'))).toBeUndefined();
    expect(getIpcErrorCode(undefined)).toBeUndefined();
    expect(getIpcErrorCode(null)).toBeUndefined();
    expect(getIpcErrorCode('字符串错误')).toBeUndefined();
  });

  it('code 字段不在合法码集合内 → undefined（防伪造）', () => {
    expect(getIpcErrorCode({ code: 'not-a-code' })).toBeUndefined();
    expect(getIpcErrorCode({ code: 42 })).toBeUndefined();
  });

  it('带合法 code 的普通对象也能识别（跨 context 无类身份，靠 duck-typing）', () => {
    expect(getIpcErrorCode({ code: 'not-connected' })).toBe('not-connected');
  });
});
