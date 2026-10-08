import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { rankByFuzzy, type FuzzyMatch } from '@/utils/fuzzy';
import { clampIndex, stepIndex } from '@/utils/listNav';

/** 命令面板条目：面板只负责检索与选择，动作由条目自带（run） */
export interface CommandEntry {
  /** 唯一 id（React key 与去重） */
  id: string;
  /** 主文本（模块名 / 连接名 / 表名） */
  label: string;
  /** 次要说明（host:port、所属库等），同时参与搜索但不显示高亮 */
  hint?: string;
  /** 分组标题（渲染为分组小标题） */
  group: string;
  /** 额外搜索关键词（连接类型、库名等），仅参与匹配不展示 */
  keywords?: string;
  /** 条目图标（如模块图标） */
  icon?: ReactNode;
  /** 选中后执行 */
  run: () => void;
}

interface Props {
  /**
   * 挂载时一次性拉取条目快照。
   * 面板生命周期内不复算数据源：开关之间数据变化极少，而每次输入都重算会白费开销。
   */
  getEntries: () => CommandEntry[];
  onClose: () => void;
}

/** 匹配结果行 */
interface Row {
  entry: CommandEntry;
  match: FuzzyMatch;
}

/** 分组后的渲染单元：index 为扁平顺序下标（键盘选中跨组连续移动） */
interface GroupBlock {
  group: string;
  rows: Array<{ row: Row; index: number }>;
}

/** 按命中位置高亮 label（positions 相对拼接后的检索文本，超出 label 的部分属于 hint/keywords，不在此高亮） */
function highlightLabel(label: string, match: FuzzyMatch): ReactNode {
  if (match.positions.length === 0) return label;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const pos of match.positions) {
    if (pos >= label.length) break;
    if (pos > cursor) nodes.push(label.slice(cursor, pos));
    nodes.push(<mark key={pos}>{label[pos]}</mark>);
    cursor = pos + 1;
  }
  if (cursor < label.length) nodes.push(label.slice(cursor));
  return nodes;
}

/**
 * 全局搜索命令面板（Ctrl+K / ⌘K）。
 *
 * 由调用方决定挂载时机（打开时才挂载），因此内部状态天然是「每次打开全新」——
 * 无需在 effect 里重置查询与选中项，也不必给组件加 open 开关。
 */
export function CommandPalette({ getEntries, onClose }: Props) {
  const [entries] = useState(getEntries);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // 挂载即聚焦输入框（面板以键盘操作为主）
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  /**
   * 先按相关度全局排序，再按分组聚合。
   * 不能直接按相邻合并分组：得分排序会让同组条目被别组穿插，分组标题反复出现。
   * 分组顺序取「组内最高分条目的位置」，因此相关度高的组整体靠前；组内仍按得分排序。
   */
  const groups = useMemo<GroupBlock[]>(() => {
    const ranked = rankByFuzzy(
      entries,
      query,
      (entry) => `${entry.label} ${entry.hint ?? ''} ${entry.keywords ?? ''}`
    );
    const byGroup = new Map<string, Row[]>();
    for (const { item, match } of ranked) {
      const row: Row = { entry: item, match };
      const list = byGroup.get(item.group);
      if (list) list.push(row);
      else byGroup.set(item.group, [row]);
    }
    let cursor = 0;
    return [...byGroup.entries()].map(([group, list]) => ({
      group,
      rows: list.map((row) => ({ row, index: cursor++ }))
    }));
  }, [entries, query]);

  const total = useMemo(
    () => groups.reduce((sum, block) => sum + block.rows.length, 0),
    [groups]
  );

  // 选中下标做边界收敛：查询变化或结果增减后不会指向不存在的行
  const selectedIndex = clampIndex(activeIndex, total);

  // 选中行滚入可视区（键盘连续移动时不至于跑出视野）
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${selectedIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  /**
   * 必须用 updater 的 `prev` 推进，不能读闭包里的 activeIndex：
   * 同一批次内的多次按键（按住方向键连发）会被 React 合并渲染，
   * 闭包值全程不变，结果是「只前进一格就卡住」。
   */
  const move = (step: number) => {
    setActiveIndex((prev) => stepIndex(prev, step, total));
  };

  const runAt = (index: number) => {
    for (const block of groups) {
      for (const cell of block.rows) {
        if (cell.index === index) {
          onClose();
          cell.row.entry.run();
          return;
        }
      }
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (selectedIndex >= 0) runAt(selectedIndex);
    }
  };

  return (
    <div className="cmdk-overlay" onClick={onClose}>
      <div
        className="cmdk"
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="cmdk-input"
          type="text"
          value={query}
          placeholder="搜索连接 / 数据表 / 模块…"
          aria-label="搜索连接、数据表或模块"
          onChange={(e) => {
            setQuery(e.target.value);
            // 查询变化立即回到首行：结果集已变，保留旧下标没有意义
            setActiveIndex(0);
          }}
          onKeyDown={onKeyDown}
        />
        <div className="cmdk-list" ref={listRef} role="listbox" aria-label="搜索结果">
          {total === 0 ? (
            <div className="cmdk-empty">{entries.length === 0 ? '暂无可搜索项' : '无匹配结果'}</div>
          ) : (
            groups.map((block) => (
              <Fragment key={block.group}>
                <div className="cmdk-group">{block.group}</div>
                {block.rows.map(({ row, index }) => (
                  <div
                    key={row.entry.id}
                    data-index={index}
                    role="option"
                    aria-selected={index === selectedIndex}
                    className={`cmdk-item${index === selectedIndex ? ' active' : ''}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => runAt(index)}
                  >
                    {row.entry.icon && <span className="cmdk-item-icon">{row.entry.icon}</span>}
                    <span className="cmdk-item-label">
                      {highlightLabel(row.entry.label, row.match)}
                    </span>
                    {row.entry.hint && <span className="cmdk-item-hint">{row.entry.hint}</span>}
                  </div>
                ))}
              </Fragment>
            ))
          )}
        </div>
        <div className="cmdk-footer">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span>{total > 0 ? `${total} 项` : ''}</span>
        </div>
      </div>
    </div>
  );
}
