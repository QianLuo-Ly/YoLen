#!/usr/bin/env node
// 样式表体检（无依赖，纯 Node）：四类"静默"问题，都是构建与单测发现不了的。
//
// 1. 死选择器   选择器里的 class 在 src 的 TS/TSX 里一个都找不到 → 只可能是历史遗留
// 2. 坏注释     段落横幅漏写注释闭合标记。CSS 注释不嵌套，紧随其后的规则会被整段吞掉，
//               而构建不报错、样式静默失效（曾让 `.result-empty` 长期不生效）
// 3. 重复选择器 同一个完整选择器出现在两个分片 → 覆盖关系取决于 global.css 的 @import 顺序
// 4. 乱码注释   GBK 被当 UTF-8 解码的残留（私用区字符 / `鍔犺浇` 这类字形），说明该段是脚本迁移的
//
// 用法：node scripts/css-audit.mjs [--json]
// 退出码：发现问题为 1（可直接用于发版前检查）
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STYLE_DIR = join(ROOT, 'src/renderer/src/styles');
const SRC_DIR = join(ROOT, 'src');
const JSON_OUT = process.argv.includes('--json');

/** 递归收集源码文件（跳过测试：测试不参与构建） */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const sourceBlob = walk(SRC_DIR)
  .map((f) => readFileSync(f, 'utf8'))
  .join('\n');

/** 动态拼接的类名前缀：`db-kind--${kind}` / `'cell-' + kind` —— 不能判死 */
const dynamicPrefixes = new Set(
  [
    ...sourceBlob.matchAll(/([A-Za-z][\w-]*)\$\{/g),
    ...sourceBlob.matchAll(/['"]([\w-]+)['"]\s*\+/g)
  ]
    .map((m) => m[1])
    .filter((p) => p.length >= 3)
);
const isDynamic = (cls) =>
  [...dynamicPrefixes].some((p) => cls.startsWith(p) || p.startsWith(cls));

/** 把 CSS 切成 注释 / 规则，并保留原始位置用于报行号 */
function parseRules(text) {
  const units = [];
  let i = 0;
  let line = 1;
  while (i < text.length) {
    if (text[i] === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(text[i])) {
      i += 1;
      continue;
    }
    if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      const raw = text.slice(i, close < 0 ? text.length : close + 2);
      units.push({
        kind: 'comment',
        raw,
        line,
        closed: close >= 0,
        start: i,
        end: close < 0 ? text.length : close + 2
      });
      line += (raw.match(/\n/g) ?? []).length;
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    const brace = text.indexOf('{', i);
    if (brace < 0) break;
    const selector = text.slice(i, brace).trim();
    let depth = 1;
    let k = brace + 1;
    while (k < text.length && depth > 0) {
      if (text[k] === '{') depth += 1;
      else if (text[k] === '}') depth -= 1;
      k += 1;
    }
    const raw = text.slice(i, k);
    units.push({ kind: 'rule', selector, raw, line, start: i, end: k });
    line += (raw.match(/\n/g) ?? []).length;
    i = k;
  }
  return units;
}

const files = readdirSync(STYLE_DIR)
  .filter((f) => f.endsWith('.css'))
  .sort();

const problems = { dead: [], brokenComment: [], mergedComment: [], duplicate: [], mojibake: [] };
const selectorOwner = new Map();
/** GBK 误解码后的典型字形 + Unicode 私用区 */
const MOJIBAKE = /[\uE000-\uF8FF]|[鍔琛鑷鏌鍒鎷绛鏈鍙瀵寮寤闈璐鏁]/;

for (const file of files) {
  const text = readFileSync(join(STYLE_DIR, file), 'utf8');
  const units = parseRules(text);

  // 坏注释：多行注释里若夹着规则，说明横幅漏了闭合标记，那条规则正被吞掉
  units.forEach((u, idx) => {
    if (u.kind !== 'comment') return;
    const swallowed = units.filter(
      (v) => v.kind === 'rule' && v.start > u.start && v.start < u.end
    );
    if (swallowed.length > 0) {
      problems.brokenComment.push({
        file,
        line: u.line,
        swallowed: swallowed.map((v) => v.selector)
      });
    }
    // 合并注释：一段注释里出现两个 `/*`，说明前一段横幅漏了闭合标记、把下一段注释吞了进来
    if ((u.raw.match(/\/\*/g) ?? []).length > 1) {
      problems.mergedComment.push({ file, line: u.line, text: u.raw.split('\n')[0].slice(0, 70) });
    }
    void idx;
  });

  for (const u of units) {
    if (u.kind !== 'rule' || u.selector.startsWith('@')) continue;
    const classes = [...u.selector.matchAll(/\.(-?[_a-zA-Z][_a-zA-Z0-9-]*)/g)].map((m) => m[1]);
    if (classes.length > 0) {
      const alive = classes.some(
        (c) => sourceBlob.includes(c) || c.startsWith('cm-') || isDynamic(c)
      );
      if (!alive) problems.dead.push({ file, line: u.line, selector: u.selector });
    }
    const key = u.selector.replace(/\s+/g, ' ');
    if (selectorOwner.has(key) && selectorOwner.get(key) !== file) {
      problems.duplicate.push({ selector: key, files: [selectorOwner.get(key), file] });
    } else {
      selectorOwner.set(key, file);
    }
  }

  text.split('\n').forEach((l, idx) => {
    if (MOJIBAKE.test(l)) {
      problems.mojibake.push({ file, line: idx + 1, text: l.trim().slice(0, 60) });
    }
  });
}

const total = Object.values(problems).reduce((n, list) => n + list.length, 0);

if (JSON_OUT) {
  console.log(JSON.stringify({ total, ...problems }, null, 2));
} else {
  const rel = (f) => relative(ROOT, join(STYLE_DIR, f)).replace(/\\/g, '/');
  const section = (title, list, fmt) => {
    if (list.length === 0) return;
    console.log(`\n${title}（${list.length}）`);
    for (const item of list.slice(0, 40)) console.log('  ' + fmt(item));
    if (list.length > 40) console.log(`  …… 另有 ${list.length - 40} 条`);
  };
  section(
    '死选择器：类名在源码里找不到',
    problems.dead,
    (p) => `${rel(p.file)}:${p.line}  ${p.selector}`
  );
  section(
    '坏注释：横幅漏了闭合标记，把规则吞进注释',
    problems.brokenComment,
    (p) => `${rel(p.file)}:${p.line}  吞掉 ${p.swallowed.length} 条规则：${p.swallowed.join(' / ')}`
  );
  section(
    '合并注释：两段注释被并成一段（横幅漏写闭合标记的痕迹）',
    problems.mergedComment,
    (p) => `${rel(p.file)}:${p.line}  ${p.text}`
  );
  section(
    '跨分片重复的完整选择器',
    problems.duplicate,
    (p) => `${p.selector}  ← ${p.files.map(rel).join(' + ')}`
  );
  section(
    '乱码注释',
    problems.mojibake,
    (p) => `${rel(p.file)}:${p.line}  ${p.text}`
  );

  console.log(
    total === 0
      ? `\n✔ 样式表体检通过：${files.length} 个分片，未发现死选择器 / 坏注释 / 重复选择器 / 乱码注释`
      : `\n✘ 共发现 ${total} 处问题`
  );
}

process.exit(total === 0 ? 0 : 1);
