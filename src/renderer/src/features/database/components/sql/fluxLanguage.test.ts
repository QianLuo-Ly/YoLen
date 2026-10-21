import { describe, expect, it } from 'vitest';
import { StringStream } from '@codemirror/language';
import { fluxToken } from './fluxLanguage';

/** 逐 token 消费一行（返回 [类型, 原文]，便于断言） */
function tokenize(line: string): Array<{ type: string | null; text: string }> {
  const stream = new StringStream(line, 4, 4);
  const out: Array<{ type: string | null; text: string }> = [];
  // 防 tokenizer 不前进导致死循环：最多按字符数 + 余量迭代
  for (let guard = 0; !stream.eol() && guard < line.length + 10; guard++) {
    const start = stream.pos;
    const type = fluxToken(stream);
    if (stream.pos === start) stream.next();
    const text = line.slice(start, stream.pos);
    if (type !== null || text.trim()) out.push({ type, text });
  }
  return out;
}

const typesOf = (line: string): Array<string | null> => tokenize(line).map((t) => t.type);

describe('fluxToken（Flux 控制台高亮 tokenizer）', () => {
  it('关键字 / 字符串 / 括号：from(bucket: "cpu")', () => {
    const tokens = tokenize('from(bucket: "cpu")');
    expect(tokens.find((t) => t.text === 'from')?.type).toBe('keyword');
    expect(tokens.find((t) => t.text === 'bucket')?.type).toBe('keyword');
    expect(tokens.find((t) => t.text === '"cpu"')?.type).toBe('string');
  });

  it('普通标识符不上色为关键字', () => {
    expect(tokenize('myVar')[0]).toEqual({ type: 'variableName', text: 'myVar' });
  });

  it('行注释吞到行尾', () => {
    const tokens = tokenize('|> limit(n: 10) // 最近十条');
    expect(tokens.at(-1)?.type).toBe('comment');
    expect(tokens.at(-1)?.text).toBe('// 最近十条');
    // 注释在整行时只有一个 token
    expect(typesOf('// 整行注释')).toEqual(['comment']);
  });

  it('duration 与数字按数字上色', () => {
    expect(tokenize('-24h')[0]).toEqual({ type: 'number', text: '-24h' });
    expect(tokenize('100')[0]).toEqual({ type: 'number', text: '100' });
  });

  it('多字符运算符不被拆开', () => {
    expect(tokenize('=>')[0]).toEqual({ type: 'operator', text: '=>' });
    expect(tokenize('==')[0]).toEqual({ type: 'operator', text: '==' });
  });

  it('未闭合字符串吞到行尾（不产生错乱 token）', () => {
    // 纯空白不产 token；from / bucket 为关键字，括号与冒号为 null，末尾未闭合字符串仍按 string 收尾
    expect(typesOf('from(bucket: "cpu')).toEqual(['keyword', null, 'keyword', null, 'string']);
  });

  it('块注释在内联时整体为 comment', () => {
    const tokens = tokenize('/* 说明 */from');
    expect(tokens[0]).toEqual({ type: 'comment', text: '/* 说明 */' });
    expect(tokens[1]?.type).toBe('keyword');
  });
});
