import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { messageOf } from '@shared/utils';
import { Card } from '@/components/ui/Card';
import { parseChangelog, parseInline } from '@/utils/changelogMd';
import type { ChangelogBlock } from '@/utils/changelogMd';
import { SettingsHeader } from './SettingsHeader';

/** 渲染行内片段（加粗 / 行内代码），不做 HTML 注入 */
function renderInline(text: string): ReactNode[] {
  return parseInline(text).map((t, i) => {
    if (t.code) return <code key={i}>{t.text}</code>;
    if (t.bold) return <strong key={i}>{t.text}</strong>;
    return t.text;
  });
}

/** 把块模型转成元素：标题 / 引用（版本摘要）/ 列表 / 代码块 / 段落 */
function renderBlocks(blocks: ChangelogBlock[]): ReactNode[] {
  return blocks.map((block, i) => {
    switch (block.type) {
      case 'heading': {
        const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4';
        return <Tag key={i}>{renderInline(block.text)}</Tag>;
      }
      case 'quote':
        return <blockquote key={i}>{renderInline(block.text)}</blockquote>;
      case 'list':
        return (
          <ul key={i} className="changelog-ul">
            {block.items.map((li, j) => (
              <li key={j}>{renderInline(li)}</li>
            ))}
          </ul>
        );
      case 'code':
        return (
          <pre key={i} className="changelog-code">
            {block.lines.join('\n')}
          </pre>
        );
      default:
        return <p key={i}>{renderInline(block.text)}</p>;
    }
  });
}

/**
 * 去掉文档首行的 H1（`# YoLen 更新日志`）。
 * 页面头部已经有「更新日志」标题，再渲染一行同名大标题是重复信息。
 */
function dropDocTitle(blocks: ChangelogBlock[]): ChangelogBlock[] {
  const first = blocks[0];
  return first?.type === 'heading' && first.level === 1 ? blocks.slice(1) : blocks;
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
          <div className="changelog-body">
            {renderBlocks(dropDocTitle(parseChangelog(content)))}
          </div>
        ) : (
          !error && <div className="response-placeholder">加载中…</div>
        )}
        {error && <div className="modal-error">{error}</div>}
      </Card>
    </div>
  );
}
