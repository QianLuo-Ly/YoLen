/**
 * CHANGELOG.md 的迷你 markdown 解析（只覆盖日志里实际用到的语法）。
 *
 * 纯函数输出中性块模型，渲染层再转 React 元素 —— 不引第三方 markdown 依赖、
 * 不用 dangerouslySetInnerHTML，源文件里出现 HTML 也只会当纯文本。
 *
 * 与标准 markdown 一致的两点（也是曾经踩过的坑）：
 * - `> xxx` 是引用块：日志里每个版本顶部的摘要段，渲染成 blockquote 而不是带 `>` 的段落
 * - 软换行合并：日志按 ~60 列硬换行，同一段/同一列表项的多行必须拼回一条，
 *   否则每行都会变成独立段落，句子被腰斩
 */

/** 块类型：标题 / 列表 / 引用 / 代码块 / 段落 */
export type ChangelogBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'code'; lines: string[] }
  | { type: 'p'; text: string };

/** 行内片段：普通文本 / 加粗 / 行内代码 */
export type InlineToken = { text: string; bold?: boolean; code?: boolean };

/** 行内代码优先于加粗（两者都按出现位置扫描） */
const INLINE_RE = /`([^`]+)`|\*\*([^*]+)\*\*/g;

/** 行内解析：支持 `代码` 与 **加粗**，未闭合的标记按原文保留 */
export function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const start = m.index ?? 0;
    if (start > last) tokens.push({ text: text.slice(last, start) });
    if (m[1] !== undefined) tokens.push({ text: m[1], code: true });
    else tokens.push({ text: m[2], bold: true });
    last = start + m[0].length;
  }
  if (last < text.length) tokens.push({ text: text.slice(last) });
  return tokens;
}

const ASCII_TAIL = /[A-Za-z0-9]$/;
const ASCII_HEAD = /^[A-Za-z0-9]/;

/**
 * 软换行拼接：仅在「两侧都是 ASCII 词字符」时补一个空格。
 * 中文/全角标点之间直接相连 —— 源文件的中文是在任意列硬换行的，
 * 补空格会变成「共用 同一」这种错位排版。
 */
export function joinSoftLines(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return ASCII_TAIL.test(a) && ASCII_HEAD.test(b) ? `${a} ${b}` : a + b;
}

const HEADING_RE = /^(#{1,4}) (.*)$/;
const QUOTE_RE = /^> ?(.*)$/;
const LIST_RE = /^[-*] (.*)$/;

/** 解析 CHANGELOG.md 为块列表（顺序即渲染顺序） */
export function parseChangelog(md: string): ChangelogBlock[] {
  const blocks: ChangelogBlock[] = [];
  /** 代码块缓冲区（非 null 即处于围栏内） */
  let code: string[] | null = null;
  /** 上一个内容行之后是否出现过空行：空行隔断「段落/引用」的续行，列表项另起时不受影响 */
  let blankPending = false;

  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();

    if (line.startsWith('```')) {
      if (code) {
        blocks.push({ type: 'code', lines: code });
        code = null;
      } else {
        code = [];
      }
      blankPending = false;
      continue;
    }
    if (code) {
      // 代码块内保留原始缩进与 markdown 标记
      code.push(raw);
      continue;
    }
    if (line === '') {
      blankPending = true;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3 | 4,
        text: heading[2].trim()
      });
      blankPending = false;
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    if (quote) {
      const prev = blocks[blocks.length - 1];
      if (!blankPending && prev?.type === 'quote') {
        prev.text = joinSoftLines(prev.text, quote[1].trim());
      } else {
        blocks.push({ type: 'quote', text: quote[1].trim() });
      }
      blankPending = false;
      continue;
    }

    const item = LIST_RE.exec(line);
    if (item) {
      const prev = blocks[blocks.length - 1];
      // 空行隔开的列表项仍属同一列表（松散列表），只有别的块类型才断开
      if (prev?.type === 'list') prev.items.push(item[1].trim());
      else blocks.push({ type: 'list', items: [item[1].trim()] });
      blankPending = false;
      continue;
    }

    // 其余内容行：粘到上一个可续行的块（软换行），否则另起段落
    const prev = blocks[blocks.length - 1];
    if (!blankPending && prev?.type === 'p') {
      prev.text = joinSoftLines(prev.text, line);
      continue;
    }
    if (!blankPending && prev?.type === 'list') {
      const i = prev.items.length - 1;
      prev.items[i] = joinSoftLines(prev.items[i], line);
      continue;
    }
    blocks.push({ type: 'p', text: line });
    blankPending = false;
  }

  if (code) blocks.push({ type: 'code', lines: code });
  return blocks;
}
