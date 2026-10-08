/**
 * 命令面板的模糊匹配（纯函数，可单测）。
 *
 * 规则：query 的字符按顺序出现在 text 中即命中（子序列匹配），
 * 「usrlst」能命中「user_list」——对齐命令行用户的跳字输入习惯。
 * 计分偏向三种更符合直觉的命中：连续命中 > 词首命中 > 普通命中，
 * 再按目标串长度与命中起始位置做相关度微调，使短名与靠前的命中排在前面。
 */

/** 词边界分隔符：连接名 / 表名里的命名分隔符，其后首字母视为词首 */
const WORD_SEPARATOR = /[\s\-_./:|\\]/;

/** 连续命中权重 */
const SCORE_CONSECUTIVE = 8;
/** 词首命中权重（如 "ul" 命中 "user_list" 的 u 与 l） */
const SCORE_WORD_START = 6;
/** 普通命中权重 */
const SCORE_PLAIN = 2;
/** 长度奖励上限：目标串越短命中越精确（"user" 命中 "user" 优于 "user_profile_bak"） */
const LENGTH_BONUS = 20;
/** 起始位置奖励上限：命中越靠前越相关 */
const HEAD_BONUS = 10;

export interface FuzzyMatch {
  /** 相关度得分（越大越相关） */
  score: number;
  /** 命中字符在 text 中的下标（升序），供界面高亮 */
  positions: number[];
}

/**
 * 单条模糊匹配。
 * @returns 命中返回得分与高亮位置；未命中返回 null；空 query 视为全部命中（score 0）
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, positions: [] };

  const lower = text.toLowerCase();
  const positions: number[] = [];
  let score = 0;
  let matched = 0;
  let prevIndex = -1;

  for (let i = 0; i < lower.length && matched < q.length; i += 1) {
    if (lower[i] !== q[matched]) continue;
    const consecutive = prevIndex === i - 1;
    const atWordStart = i === 0 || WORD_SEPARATOR.test(lower[i - 1] ?? '');
    score += consecutive ? SCORE_CONSECUTIVE : atWordStart ? SCORE_WORD_START : SCORE_PLAIN;
    positions.push(i);
    prevIndex = i;
    matched += 1;
  }

  if (matched < q.length) return null;

  score += Math.max(0, LENGTH_BONUS - text.length);
  score += Math.max(0, HEAD_BONUS - (positions[0] ?? 0));
  return { score, positions };
}

/**
 * 批量过滤 + 排序。
 * 得分降序；同分保持输入顺序（稳定排序），避免每次输入时同分条目在结果里乱跳。
 */
export function rankByFuzzy<T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string
): Array<{ item: T; match: FuzzyMatch }> {
  const ranked: Array<{ item: T; match: FuzzyMatch; order: number }> = [];
  items.forEach((item, order) => {
    const match = fuzzyMatch(query, toText(item));
    if (match) ranked.push({ item, match, order });
  });
  ranked.sort((a, b) => b.match.score - a.match.score || a.order - b.order);
  return ranked.map(({ item, match }) => ({ item, match }));
}
