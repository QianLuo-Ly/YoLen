import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Prec } from '@codemirror/state';
import { tags as t } from '@lezer/highlight';

/**
 * SQL 控制台语法高亮：对齐 DataGrip（IntelliJ 平台）默认配色。
 * 深色主题（纯黑底）：Darcula —— 关键字加粗橙色（标志性）、标识符浅灰、字符串绿、数字蓝、注释灰斜体；
 * 浅色主题（纯白底）：IntelliJ Light —— 关键字加粗深蓝、字符串绿、数字蓝、标识符黑。
 * 通过 Prec.high 叠加，压过 oneDark / 默认高亮样式中对应 tag 的颜色；
 * 未覆盖的稀有 tag（meta/link/escape 等）回退给主题自带高亮。
 */

/** 深色（纯黑底 #000）：DataGrip Darcula 配色 */
export const consoleHighlightDark = HighlightStyle.define([
  { tag: t.keyword, color: '#CC7832', fontWeight: 'bold' },
  { tag: t.typeName, color: '#CC7832' },
  { tag: t.standard(t.name), color: '#FFC66D' },
  { tag: t.function(t.variableName), color: '#FFC66D' },
  { tag: t.string, color: '#6A8759' },
  // 引号标识符（"table"."col"）：属标识符而非字符串
  { tag: t.special(t.string), color: '#A9B7C6' },
  { tag: t.number, color: '#6897BB' },
  { tag: t.bool, color: '#6897BB' },
  { tag: t.null, color: '#CC7832', fontWeight: 'bold' },
  { tag: t.atom, color: '#6897BB' },
  { tag: t.comment, color: '#808080', fontStyle: 'italic' },
  { tag: t.operator, color: '#A9B7C6' },
  { tag: t.punctuation, color: '#A9B7C6' },
  { tag: t.paren, color: '#A9B7C6' },
  { tag: t.brace, color: '#A9B7C6' },
  { tag: t.squareBracket, color: '#A9B7C6' },
  // 表名 / 列名 / 别名：浅灰蓝
  { tag: t.name, color: '#A9B7C6' },
  // 变量（@x 等）
  { tag: t.special(t.name), color: '#FD971F' }
]);

/** 浅色（纯白底 #fff）：IntelliJ Light（DataGrip 默认亮色主题）配色 */
export const consoleHighlightLight = HighlightStyle.define([
  { tag: t.keyword, color: '#0033B3', fontWeight: 'bold' },
  { tag: t.typeName, color: '#0033B3' },
  { tag: t.standard(t.name), color: '#000000' },
  { tag: t.function(t.variableName), color: '#000000' },
  { tag: t.string, color: '#008000' },
  { tag: t.special(t.string), color: '#000000' },
  { tag: t.number, color: '#0000FF' },
  { tag: t.bool, color: '#0000FF' },
  { tag: t.null, color: '#0033B3', fontWeight: 'bold' },
  { tag: t.atom, color: '#0000FF' },
  { tag: t.comment, color: '#808080', fontStyle: 'italic' },
  { tag: t.operator, color: '#000000' },
  { tag: t.punctuation, color: '#000000' },
  { tag: t.paren, color: '#000000' },
  { tag: t.brace, color: '#000000' },
  { tag: t.squareBracket, color: '#000000' },
  { tag: t.name, color: '#000000' },
  { tag: t.special(t.name), color: '#0000FF' }
]);

/** 按当前主题叠加控制台高亮（Prec.high 保证覆盖主题自带样式） */
export function consoleHighlight(dark: boolean) {
  return Prec.high(syntaxHighlighting(dark ? consoleHighlightDark : consoleHighlightLight));
}
