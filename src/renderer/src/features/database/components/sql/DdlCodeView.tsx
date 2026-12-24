import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { formatDdl, tokenizeSql, type SqlTokenKind } from './ddlFormat';

/** token 种类 → 着色样式类（.ddl-code 作用域内定义于 styles/database.css） */
const TOKEN_CLASS: Record<Exclude<SqlTokenKind, 'ws'>, string> = {
  comment: 'ddl-sql-comment',
  string: 'ddl-sql-str',
  qident: 'ddl-sql-ident',
  number: 'ddl-sql-num',
  keyword: 'ddl-sql-kw',
  type: 'ddl-sql-type',
  word: 'ddl-sql-word',
  punct: 'ddl-sql-punct',
  op: 'ddl-sql-op'
};

interface Props {
  sql: string;
}

/**
 * DDL 只读代码展示：自动缩进（CREATE TABLE 结构化重排）+ 语法着色 + 行号 + 横向滚动。
 * 格式化是纯展示层处理（仅动空白，见 ddlFormat.ts），复制按钮仍应复制调用方手里的原文。
 */
export function DdlCodeView({ sql }: Props) {
  const { lines, charCount } = useMemo(() => {
    const text = formatDdl(sql);
    const lines: ReactNode[][] = [[]];
    let key = 0;
    for (const token of tokenizeSql(text)) {
      if (token.kind === 'ws') {
        const parts = token.text.split('\n');
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) lines.push([]);
          if (parts[i]) lines[lines.length - 1].push(parts[i]);
        }
        continue;
      }
      const cls = TOKEN_CLASS[token.kind];
      lines[lines.length - 1].push(
        <span key={`k${key++}`} className={cls}>
          {token.text}
        </span>
      );
    }
    return { lines, charCount: text.length };
  }, [sql]);

  return (
    <div className="ddl-block">
      <div className="ddl-meta">
        <span className="ddl-flag">SQL</span>
        <span className="ddl-meta-hint">自动缩进 · 语法高亮</span>
        <span className="ddl-meta-stats">
          {lines.length} 行 · {charCount} 字符
        </span>
      </div>
      <div className="ddl-code" tabIndex={0} role="region" aria-label="SQL 代码">
        <pre className="ddl-code-pre">
          {lines.map((nodes, index) => (
            <div className="ddl-line" key={index}>
              <span className="ddl-lineno" aria-hidden="true">
                {index + 1}
              </span>
              <span className="ddl-linecode">{nodes.length > 0 ? nodes : ' '}</span>
            </div>
          ))}
        </pre>
      </div>
    </div>
  );
}
