import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { messageOf } from '@shared/utils';
import { Card } from '@/components/ui/Card';
import { SettingsHeader } from './SettingsHeader';

/** 内联 markdown：**加粗** 解析（不解析 HTML，保证安全） */
function inlineMd(text: string): ReactNode[] {
  const parts = text.split(/\*\*(.+?)\*\*/g);
  return parts.map((p, i) => (i % 2 === 1 ? <strong key={i}>{p}</strong> : p));
}

/**
 * 迷你 markdown → 元素渲染（无依赖、无 dangerouslySetInnerHTML）。
 * 支持：#/##/### 标题、- 列表、``` 代码块、**加粗**、段落。
 */
function renderMarkdown(md: string): ReactNode[] {
  const lines = md.split('\n');
  const out: ReactNode[] = [];
  let key = 0;
  let inCode = false;
  let codeLines: string[] = [];
  let list: string[] = [];

  const flushList = () => {
    if (list.length > 0) {
      out.push(
        <ul key={key++} className="changelog-ul">
          {list.map((li, i) => (
            <li key={i}>{inlineMd(li)}</li>
          ))}
        </ul>
      );
      list = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      flushList();
      if (inCode) {
        out.push(
          <pre key={key++} className="changelog-code">
            {codeLines.join('\n')}
          </pre>
        );
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (trimmed.startsWith('#### ')) {
      flushList();
      out.push(<h4 key={key++}>{inlineMd(trimmed.slice(5))}</h4>);
      continue;
    }
    if (trimmed.startsWith('### ')) {
      flushList();
      out.push(<h3 key={key++}>{inlineMd(trimmed.slice(4))}</h3>);
      continue;
    }
    if (trimmed.startsWith('## ')) {
      flushList();
      out.push(<h2 key={key++}>{inlineMd(trimmed.slice(3))}</h2>);
      continue;
    }
    if (trimmed.startsWith('# ')) {
      flushList();
      out.push(<h1 key={key++}>{inlineMd(trimmed.slice(2))}</h1>);
      continue;
    }
    if (/^[-*] /.test(trimmed)) {
      list.push(trimmed.replace(/^[-*] /, ''));
      continue;
    }
    if (trimmed === '') {
      flushList();
      continue;
    }
    flushList();
    out.push(<p key={key++}>{inlineMd(trimmed)}</p>);
  }
  flushList();
  if (inCode) {
    out.push(
      <pre key={key++} className="changelog-code">
        {codeLines.join('\n')}
      </pre>
    );
  }
  return out;
}

/**
 * 更新日志页：读取并展示 CHANGELOG.md。
 * 独立菜单项；卡片占满可视高度、正文在卡片内滚动（长日志不撑长页面）。
 */
export function ChangelogSettings() {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.yolen
      .getChangelog()
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setContent(res.content);
        } else {
          setError(res.error ?? '读取更新日志失败');
        }
      })
      .catch((e) => {
        if (!cancelled) setError(messageOf(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="settings-section changelog-section">
      <SettingsHeader title="更新日志" description="各版本的新增、修复与变更记录（CHANGELOG.md）" />

      <Card>
        {content != null ? (
          <div className="changelog-body">{renderMarkdown(content)}</div>
        ) : (
          !error && <div className="response-placeholder">加载中…</div>
        )}
        {error && <div className="modal-error">{error}</div>}
      </Card>
    </div>
  );
}
