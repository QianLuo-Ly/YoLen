import { describe, expect, it } from 'vitest';
import { joinSoftLines, parseChangelog, parseInline } from './changelogMd';

describe('parseChangelog', () => {
  it('把 > 摘要段解析成引用块，且不残留 > 符号', () => {
    const md = [
      '## [1.9.4] - 2026-11-18',
      '',
      '> 第一行摘要，',
      '> 第二行摘要。',
      '',
      '### 修复'
    ].join('\n');
    const blocks = parseChangelog(md);
    expect(blocks[0]).toEqual({ type: 'heading', level: 2, text: '[1.9.4] - 2026-11-18' });
    expect(blocks[1]).toEqual({ type: 'quote', text: '第一行摘要，第二行摘要。' });
    expect(blocks[2]).toEqual({ type: 'heading', level: 3, text: '修复' });
  });

  it('引用的多行中文按原样相连（不插空格）', () => {
    const blocks = parseChangelog(['> 共用', '> 同一 mysql2 包）仍显示旧状态'].join('\n'));
    expect(blocks).toEqual([{ type: 'quote', text: '共用同一 mysql2 包）仍显示旧状态' }]);
  });

  it('列表项的续行并回同一项', () => {
    const md = ['- **甲**：第一行，', '  第二行收尾', '- 乙项'].join('\n');
    expect(parseChangelog(md)).toEqual([
      { type: 'list', items: ['**甲**：第一行，第二行收尾', '乙项'] }
    ]);
  });

  it('空行分隔的列表项仍属同一列表，空行后的普通段落另起', () => {
    const md = ['- 甲', '', '- 乙', '', '普通段落'].join('\n');
    expect(parseChangelog(md)).toEqual([
      { type: 'list', items: ['甲', '乙'] },
      { type: 'p', text: '普通段落' }
    ]);
  });

  it('空行之后的续行不再并入上一段', () => {
    const md = ['第一段', '', '第二段', '仍是第二段'].join('\n');
    expect(parseChangelog(md)).toEqual([
      { type: 'p', text: '第一段' },
      { type: 'p', text: '第二段仍是第二段' }
    ]);
  });

  it('标题按层级识别（#### 不被 ## 抢先匹配）', () => {
    const blocks = parseChangelog(['# 日志', '## 版本', '### 分类', '#### 细项'].join('\n'));
    expect(blocks.map((b) => (b.type === 'heading' ? b.level : b.type))).toEqual([1, 2, 3, 4]);
  });

  it('代码块原样保留，块内的 # 与 > 不被当作标题或引用', () => {
    const md = ['```', '> not a quote', '# not a heading', '  indented', '```'].join('\n');
    expect(parseChangelog(md)).toEqual([
      { type: 'code', lines: ['> not a quote', '# not a heading', '  indented'] }
    ]);
  });

  it('未闭合的代码围栏也能收尾（不丢内容）', () => {
    const blocks = parseChangelog(['```', 'echo 1'].join('\n'));
    expect(blocks).toEqual([{ type: 'code', lines: ['echo 1'] }]);
  });

  it('英文软换行之间补空格', () => {
    const blocks = parseChangelog(['the quick brown', 'fox jumps'].join('\n'));
    expect(blocks).toEqual([{ type: 'p', text: 'the quick brown fox jumps' }]);
  });
});

describe('joinSoftLines', () => {
  it('中文边界不插空格', () => {
    expect(joinSoftLines('共用', '同一')).toBe('共用同一');
    expect(joinSoftLines('问题：', '一处理')).toBe('问题：一处理');
  });

  it('ASCII 词字符边界插一个空格', () => {
    expect(joinSoftLines('port', 'forwarding')).toBe('port forwarding');
  });

  it('一侧为中文标点时直接相连', () => {
    expect(joinSoftLines('WebSocket /', '端口转发')).toBe('WebSocket /端口转发');
  });
});

describe('parseInline', () => {
  it('解析加粗与行内代码', () => {
    expect(parseInline('修复 **标题** 和 `code`')).toEqual([
      { text: '修复 ' },
      { text: '标题', bold: true },
      { text: ' 和 ' },
      { text: 'code', code: true }
    ]);
  });

  it('未闭合的标记按原文保留', () => {
    expect(parseInline('**没闭合')).toEqual([{ text: '**没闭合' }]);
    expect(parseInline('`没闭合')).toEqual([{ text: '`没闭合' }]);
  });

  it('普通文本原样返回', () => {
    expect(parseInline('纯文本')).toEqual([{ text: '纯文本' }]);
  });
});
