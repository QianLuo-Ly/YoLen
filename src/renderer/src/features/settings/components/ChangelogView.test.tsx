// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { ChangelogSettings } from './ChangelogView';

/** 与 CHANGELOG.md 同构的片段：版本摘要用 > 引用块、列表项按 ~60 列硬换行 */
const MD = [
  '# YoLen 更新日志',
  '',
  '## [1.9.4] - 2026-11-18',
  '',
  '> 集中修复驱动管理页的状态联动与下载提示问题：',
  '> Oracle 与 Elasticsearch 查询失败、表清单静默截断；',
  '> 经跳板机连接的主机指纹也完整记录。',
  '',
  '### 🐛 修复',
  '',
  '- **驱动管理页状态不联动**：更新 MySQL 驱动后，MariaDB / Doris（共用',
  '  同一 mysql2 包）仍显示旧状态',
  '- **Elasticsearch 查询必报 400**：错误为（`Unknown key for a START_OBJECT in [signal]`）'
].join('\n');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ChangelogSettings', () => {
  it('版本摘要渲染为引用块，不把 > 符号当正文显示', async () => {
    vi.stubGlobal('yolen', { getChangelog: async () => ({ ok: true, content: MD }) });
    const { container } = render(<ChangelogSettings />);

    await waitFor(() => expect(container.querySelector('blockquote')).toBeTruthy());
    const quote = container.querySelector('blockquote')!;
    expect(quote.textContent).toBe(
      '集中修复驱动管理页的状态联动与下载提示问题：Oracle 与 Elasticsearch 查询失败、' +
        '表清单静默截断；经跳板机连接的主机指纹也完整记录。'
    );
    // 回归护栏：正文任何块都不应以 > 开头（旧实现会把引用块原样吐成段落）
    const texts = [...container.querySelectorAll('p, li')].map((el) => el.textContent ?? '');
    expect(texts.some((t) => t.trimStart().startsWith('>'))).toBe(false);
  });

  it('列表项的硬换行并回同一项，加粗与行内代码正常渲染', async () => {
    vi.stubGlobal('yolen', { getChangelog: async () => ({ ok: true, content: MD }) });
    const { container } = render(<ChangelogSettings />);

    await waitFor(() => expect(container.querySelectorAll('li').length).toBe(2));
    const items = [...container.querySelectorAll('li')];
    expect(items[0].textContent).toBe(
      '驱动管理页状态不联动：更新 MySQL 驱动后，MariaDB / Doris（共用同一 mysql2 包）仍显示旧状态'
    );
    expect(items[0].querySelector('strong')?.textContent).toBe('驱动管理页状态不联动');
    expect(items[1].querySelector('code')?.textContent).toBe(
      'Unknown key for a START_OBJECT in [signal]'
    );
  });

  it('标题按层级渲染，且去掉与页面标题重复的文档 H1', async () => {
    vi.stubGlobal('yolen', { getChangelog: async () => ({ ok: true, content: MD }) });
    const { container } = render(<ChangelogSettings />);

    await waitFor(() => expect(container.querySelector('.changelog-body h2')).toBeTruthy());
    const body = container.querySelector('.changelog-body')!;
    // 文档首行 `# YoLen 更新日志` 与页面标题「更新日志」重复，不渲染
    expect(body.querySelector('h1')).toBeNull();
    expect(body.querySelector('h2')?.textContent).toBe('[1.9.4] - 2026-11-18');
    expect(body.querySelector('h3')?.textContent).toBe('🐛 修复');
  });
});
