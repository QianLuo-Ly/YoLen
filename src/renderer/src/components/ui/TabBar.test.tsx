// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { TabBar } from './TabBar';

/**
 * 折行上限的行为契约：**只有标签变多才淘汰**，窗口/侧栏变窄只让标签栏内部滚动。
 * 原因是淘汰是破坏性的（SSH 会话断开、SQL 草稿丢失），不能因为用户拖窄窗口就触发。
 *
 * jsdom 不做布局，`offsetTop` 恒为 0，因此这里用一个桩按「同容器内第几个标签 ÷ 每行容量」
 * 伪造行位置——改 `perRow` 即等价于改窗口宽度。
 */
let perRow = 4;
const originalOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');

beforeEach(() => {
  perRow = 4;
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement): number {
      if (!this.classList?.contains('tab-item') || !this.parentElement) return 0;
      const items = [...this.parentElement.querySelectorAll('.tab-item')];
      return Math.floor(items.indexOf(this) / perRow) * 32;
    }
  });
});

afterEach(() => {
  cleanup();
  if (originalOffsetTop) {
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', originalOffsetTop);
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetTop;
  }
});

function makeTabs(count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: `t${i}`, label: `表 ${i}` }));
}

/** 模拟真实调用方：每次渲染都重建 tabs 数组，并像 ModuleContent 一样「溢出时关掉最早的标签」 */
function Harness({ initialCount, onOverflow }: { initialCount: number; onOverflow: () => void }) {
  const [tabs, setTabs] = useState(() => makeTabs(initialCount));
  const [, bump] = useState(0);
  return (
    <div>
      <button onClick={() => bump((n) => n + 1)}>rerender</button>
      <button
        onClick={() => setTabs((prev) => [...prev, { id: `new${prev.length}`, label: '新标签' }])}
      >
        add
      </button>
      <TabBar
        tabs={tabs.map((t) => ({ id: t.id, label: t.label }))}
        activeId={tabs[0]?.id ?? null}
        onActivate={() => {}}
        onClose={(id) => setTabs((prev) => prev.filter((t) => t.id !== id))}
        onOverflow={() => {
          onOverflow();
          setTabs((prev) => prev.slice(1));
        }}
      />
      <span data-testid="count">{tabs.length}</span>
    </div>
  );
}

describe('TabBar 折行上限', () => {
  it('三行以内不淘汰标签', () => {
    const onOverflow = vi.fn();
    render(<Harness initialCount={12} onOverflow={onOverflow} />);

    expect(onOverflow).not.toHaveBeenCalled();
    expect(screen.getByTestId('count')).toHaveTextContent('12');
  });

  it('新增标签导致超过三行时，淘汰最早打开的标签直至放得下', () => {
    const onOverflow = vi.fn();
    render(<Harness initialCount={12} onOverflow={onOverflow} />);

    fireEvent.click(screen.getByText('add'));
    // 13 个标签 → 4 行；关掉 1 个回到 3 行即停
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('count')).toHaveTextContent('12');
  });

  it('窗口变窄（每行容量变小）超出行数上限时不淘汰标签', () => {
    const onOverflow = vi.fn();
    render(<Harness initialCount={12} onOverflow={onOverflow} />);
    expect(onOverflow).not.toHaveBeenCalled();

    // 宽度收窄：12 个标签从 3 行变 12 行，交给标签栏自身纵向滚动
    perRow = 1;
    fireEvent.click(screen.getByText('rerender'));

    expect(onOverflow).not.toHaveBeenCalled();
    expect(screen.getByTestId('count')).toHaveTextContent('12');
  });

  it('变窄后再次新增标签，仍会淘汰到放得下', () => {
    const onOverflow = vi.fn();
    render(<Harness initialCount={4} onOverflow={onOverflow} />);

    // 先收窄到每行 1 个：4 个标签 = 4 行，但不淘汰
    perRow = 1;
    fireEvent.click(screen.getByText('rerender'));
    expect(onOverflow).not.toHaveBeenCalled();

    // 再新增一个标签：仍超限 → 淘汰到只剩 3 个
    fireEvent.click(screen.getByText('add'));
    expect(onOverflow).toHaveBeenCalled();
    expect(screen.getByTestId('count')).toHaveTextContent('3');
  });
});
