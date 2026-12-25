import { useEffect, useMemo, useRef, useState } from 'react';
import type { DbFieldInfo, DbQueryResult } from '@shared/types';
import { KeyIcon } from '@/components/icons/index';
import { useTableColumns } from '../../hooks/useTableColumns';
import { fieldTip, formatCell, formatText } from './cellFormat';
import { copyText } from '@/utils/clipboard';

interface Props {
  result: DbQueryResult;
  /** 选中行索引集合（提供时启用行选择列） */
  selectedRows?: Set<number>;
  /** 切换某行选中状态（additive = Ctrl/⌘ 多选追加/移除；否则单选） */
  onToggleRow?: (index: number, additive?: boolean) => void;
  /** 表字段元数据（列名 → 类型/注释），用于表头悬停提示 */
  fieldsInfo?: Record<string, DbFieldInfo>;
  /** 单元格编辑保存回调（双击单元格 → 修改值 → 提交） */
  onCellEdit?: (rowIndex: number, field: string, value: string) => Promise<void> | void;
  /** 当前排序（提供时表头可点击排序） */
  sort?: { col: string; dir: 'ASC' | 'DESC' } | null;
  /** 点击表头切换排序 */
  onSort?: (col: string) => void;
  /** 行右键操作回调（复制 SQL / 生成请求） */
  onRowAction?: (rowIndex: number, action: RowAction) => void;
  /** 列宽记忆键（按表维度持久化列宽到 localStorage） */
  widthKey?: string;
  /** 行内新增行编辑状态（提供时在表格末尾渲染可编辑新行） */
  insertRow?: InsertRowState | null;
  /** 待提交删除行索引（红色标记，点「提交」后生效） */
  pendingDeleteIndexes?: Set<number>;
  /** 待提交单元格更新（key = "行:字段" → 记录内容，黄色标记，点「提交」后生效；仅用存在性判断） */
  pendingUpdateCells?: Record<string, { value: string; fp?: string }>;
  /**
   * Delete 键删除选中行（主流客户端习惯：选中行后按 Delete 标记删除）。
   * 未提供时 Delete 键不生效；实际删除仍走工具栏的「提交」确认，不直接落库。
   */
  onDeleteSelectedRows?: () => void;
}

/** 行内新增行编辑状态（DataGrip 风格：表格末尾直接输入新行，提交由工具栏统一触发） */
export interface InsertRowState {
  /** 各字段当前输入值（空串 = 未填写） */
  values: Record<string, string>;
  /** 字段值变化 */
  onChange: (field: string, value: string) => void;
  /** 取消（Esc） */
  onCancel: () => void;
  /** 提交中（禁用输入） */
  submitting: boolean;
}

interface TooltipState {
  text: string;
}

interface EditingState {
  row: number;
  field: string;
  value: string;
}

interface CtxCellState {
  row: number;
  field: string;
  x: number;
  y: number;
}

/** 行级右键操作 */
export type RowAction = 'insert' | 'update' | 'where' | 'api';

interface RowMenuState {
  x: number;
  y: number;
  rowIndex: number;
}

const TIP_DELAY = 600;

/** 渲染行数上限：超出只显示前 N 行 + 截断提示，避免万行结果卡死 UI */
const MAX_RENDER_ROWS = 500;

/** 查询结果展示：查询语句渲染表格，增删改显示受影响行数 */
export function ResultTable({
  result,
  selectedRows,
  onToggleRow,
  fieldsInfo,
  onCellEdit,
  sort,
  onSort,
  onRowAction,
  widthKey,
  insertRow,
  pendingDeleteIndexes,
  pendingUpdateCells,
  onDeleteSelectedRows
}: Props) {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [ctxCell, setCtxCell] = useState<CtxCellState | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  /**
   * 活动单元格（单击定位）：供 Ctrl+C 直接复制该单元格。
   * 主流客户端里「单击单元格 + Ctrl+C」是最常用的取值方式，不该逼用户先开右键菜单。
   */
  const [activeCell, setActiveCell] = useState<{ row: number; field: string } | null>(null);
  // 列宽/列序/拖拽排序：useTableColumns 管理（hooks/useTableColumns.ts，按表维度持久化）
  // DOM refs 在组件内声明并传入 hook（拖拽幽灵/指示线由 ref 直写样式，不触发重渲染）
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const ghostLabelRef = useRef<HTMLSpanElement | null>(null);
  const dropLineRef = useRef<HTMLDivElement | null>(null);
  // 重名列：驱动把行拼成对象时，同名字段只剩一个键（后者覆盖前者），
  // 照原样渲染会得到「两列显示同一个值」+ React key 冲突，且用户无从察觉值已错。
  // 这里折叠重复列并显式提示：原值在驱动侧已丢失，只能让用户用 AS 别名重新查。
  const { uniqueFields, duplicateFields } = useMemo(() => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const field of result.fields) {
      if (seen.has(field)) {
        if (!duplicates.includes(field)) duplicates.push(field);
      } else {
        seen.add(field);
      }
    }
    return {
      uniqueFields: duplicates.length > 0 ? [...seen] : result.fields,
      duplicateFields: duplicates
    };
  }, [result.fields]);

  const columns = useTableColumns({
    fields: uniqueFields,
    widthKey,
    wrapRef,
    ghostRef,
    ghostLabelRef,
    dropLineRef
  });
  const timerRef = useRef<number | null>(null);
  // 字段提示浮层 DOM（位置由 mousemove 直写，避免每帧 setState 重渲染大表）
  const tipRef = useRef<HTMLDivElement | null>(null);

  // 右键菜单关闭：点击任意处 / Esc（单元格菜单与行菜单共用）
  useEffect(() => {
    if (!ctxCell && !rowMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCtxCell(null);
        setRowMenu(null);
      }
    };
    const onAnyClick = () => {
      setCtxCell(null);
      setRowMenu(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onAnyClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onAnyClick);
    };
  }, [ctxCell, rowMenu]);

  // 卸载时清理延迟定时器
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    []
  );

  // 结果集换了（刷新 / 排序 / 筛选）：活动单元格指向的行已不是原来那条，清掉避免复制到错的数据
  useEffect(() => {
    // 微任务调度：规避 effect 内同步 setState 级联渲染（与 TableDataView 首屏加载同一处理）
    void Promise.resolve().then(() => setActiveCell(null));
  }, [result]);

  /**
   * 键盘操作对齐主流客户端：Ctrl+C 复制活动单元格、Delete 标记删除选中行、Esc 取消定位。
   * 标签页保活（keepalive-pane）会让隐藏视图也收到 window 事件，故按可见性过滤。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((wrapRef.current?.getClientRects().length ?? 0) === 0) return;
      const target = e.target as HTMLElement | null;
      // 输入框/编辑器内不抢键（编辑单元格时 Delete 是删字符、Ctrl+C 是复制文本）
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Escape') {
        setActiveCell(null);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        if (!activeCell) return;
        // 用户自己拖选了文本：让浏览器默认复制生效（复制的应是选区而非整个单元格）
        if (window.getSelection()?.toString()) return;
        const row = result.rows[activeCell.row];
        if (!row) return;
        e.preventDefault();
        void copyText(formatText(row[activeCell.field]));
        return;
      }
      if (e.key === 'Delete' && onDeleteSelectedRows && (selectedRows?.size ?? 0) > 0) {
        e.preventDefault();
        onDeleteSelectedRows();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeCell, result.rows, selectedRows, onDeleteSelectedRows]);

  /**
   * 单元格类名：活动格与「待提交更新」标记可以并存。
   * 早前用三元二选一，点一下待提交的单元格就会把黄色标记盖掉——用户以为改动没了。
   */
  const cellClass = (row: number, field: string): string | undefined => {
    const isActive = activeCell?.row === row && activeCell.field === field;
    const stateClass =
      pendingUpdateCells?.[`${row}:${field}`] !== undefined
        ? 'result-cell-pending-update'
        : onCellEdit
          ? 'result-cell-editable'
          : '';
    return (
      [isActive ? 'result-cell-active' : '', stateClass].filter(Boolean).join(' ') || undefined
    );
  };

  const showTip = (e: React.MouseEvent, text: string) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setTip({ text });
      // 浮层定位由 moveTip 的 ref 直写；首次显示 rAF 确保 DOM 已挂载
      requestAnimationFrame(() => {
        if (tipRef.current) {
          tipRef.current.style.left = `${e.clientX + 14}px`;
          tipRef.current.style.top = `${e.clientY + 16}px`;
        }
      });
    }, TIP_DELAY);
  };

  // 鼠标移动只更新浮层 DOM 位置（不触发 React 重渲染，避免大表悬停卡顿）
  const moveTip = (e: React.MouseEvent) => {
    if (tipRef.current) {
      tipRef.current.style.left = `${e.clientX + 14}px`;
      tipRef.current.style.top = `${e.clientY + 16}px`;
    }
  };

  const hideTip = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    setTip(null);
  };

  const copyCell = async () => {
    if (ctxCell && result.rows[ctxCell.row]) {
      await copyText(formatText(result.rows[ctxCell.row][ctxCell.field]));
    }
    setCtxCell(null);
  };

  const copyRow = async () => {
    if (ctxCell && result.rows[ctxCell.row]) {
      await copyText(JSON.stringify(result.rows[ctxCell.row], null, 2));
    }
    setCtxCell(null);
  };

  if (!result.ok) {
    return <div className="db-error">{result.error ?? '查询失败'}</div>;
  }

  if (result.fields.length === 0) {
    return (
      <div className="db-affected">
        执行成功，影响 {result.rowCount} 行（{result.durationMs} ms）
      </div>
    );
  }

  // 主键列数（>1 时为联合主键，各列标注序号）
  const primaryCount = fieldsInfo ? Object.values(fieldsInfo).filter((f) => f.isPrimary).length : 0;

  return (
    <div className="result-table-wrap" ref={wrapRef}>
      {duplicateFields.length > 0 && (
        <div className="result-dup-hint" role="status">
          结果含重名列 {duplicateFields.map((f) => `「${f}」`).join('、')}
          ，同名值在驱动层已被覆盖，此处仅展示第一列；请用 <code>AS</code> 起别名后重查。
        </div>
      )}
      <table className="result-table">
        <thead>
          <tr>
            {/* 行号列（DataGrip 风格） */}
            <th className="result-row-num result-row-num-head" />
            {columns.displayOrder.map((f) => {
              const info = fieldsInfo?.[f];
              const active = sort?.col === f;
              const draggableCol = columns.displayOrder.length > 1;
              const cls =
                `${onSort ? 'result-th-sortable' : ''}` +
                `${draggableCol ? ' result-th-draggable' : ''}` +
                `${columns.dragField === f ? ' result-th-dragging' : ''}`;
              return (
                <th
                  key={f}
                  data-field={f}
                  className={cls.trim() || undefined}
                  style={columns.colWidths[f] ? { width: columns.colWidths[f] } : undefined}
                  tabIndex={onSort ? 0 : undefined}
                  role={onSort ? 'button' : undefined}
                  aria-sort={active ? (sort.dir === 'ASC' ? 'ascending' : 'descending') : 'none'}
                  onPointerDown={(e) => columns.onHeaderPointerDown(e, f)}
                  onMouseEnter={(e) => {
                    const text = fieldTip(info, primaryCount);
                    if (text) showTip(e, text);
                  }}
                  onMouseMove={moveTip}
                  onMouseLeave={hideTip}
                  onClick={() => {
                    // 拖拽排序结束时紧随的 click 不算排序点击
                    if (columns.wasDraggingRef.current) return;
                    onSort?.(f);
                  }}
                  onKeyDown={(e) => {
                    if (onSort && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      onSort(f);
                    }
                  }}
                >
                  {info?.isPrimary && (
                    <span className="result-pk">
                      <KeyIcon size={13} className="result-key-icon" />
                      {primaryCount > 1 && info.primaryOrder != null && (
                        <sup className="result-pk-order">{info.primaryOrder}</sup>
                      )}
                    </span>
                  )}
                  {f}
                  {onSort && (
                    <span className={`result-sort${active ? ' active' : ''}`}>
                      {active ? (sort.dir === 'ASC' ? '▲' : '▼') : '↕'}
                    </span>
                  )}
                  <span
                    className="col-resizer"
                    onMouseDown={(e) => columns.startResize(e, f)}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                  />
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {result.rows.length === 0 && (
            <tr>
              <td className="result-empty" colSpan={result.fields.length + 1}>
                （空结果集）
              </td>
            </tr>
          )}
          {insertRow && (
            <tr className="result-row-insert">
              <td className="result-row-num result-insert-actions">
                <button
                  className="insert-action-btn cancel"
                  title="取消新增 (Esc)"
                  onClick={insertRow.onCancel}
                >
                  ✕
                </button>
              </td>
              {columns.displayOrder.map((f, idx) => {
                const info = fieldsInfo?.[f];
                const autoInc = info?.isAutoIncrement === true;
                // 光标聚焦到第一个可编辑字段（自增列禁用，跳过）
                const firstEditable = columns.displayOrder.findIndex(
                  (ff) => fieldsInfo?.[ff]?.isAutoIncrement !== true
                );
                return (
                  <td key={f} className="result-cell-editing">
                    <input
                      className="cell-editor"
                      value={autoInc ? '' : (insertRow.values[f] ?? '')}
                      placeholder={autoInc ? '自增，自动生成' : info?.type}
                      spellCheck={false}
                      autoFocus={idx === firstEditable}
                      disabled={autoInc || insertRow.submitting}
                      onChange={(e) => insertRow.onChange(f, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          insertRow.onCancel();
                        }
                      }}
                    />
                  </td>
                );
              })}
            </tr>
          )}
          {result.rows.slice(0, MAX_RENDER_ROWS).map((row, i) => {
            const selected = selectedRows?.has(i) ?? false;
            const pendingDelete = pendingDeleteIndexes?.has(i) ?? false;
            return (
              <tr
                key={i}
                className={
                  selected
                    ? 'result-row-selected'
                    : pendingDelete
                      ? 'result-row-pending-delete'
                      : undefined
                }
                onClick={(e) => onToggleRow?.(i, e.ctrlKey || e.metaKey)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxCell(null);
                  setRowMenu({ x: e.clientX, y: e.clientY, rowIndex: i });
                }}
              >
                {/* 行号（DataGrip 风格） */}
                <td className="result-row-num">{i + 1}</td>
                {columns.displayOrder.map((f) => {
                  // 当前单元格编辑中 → 渲染输入框
                  if (editing?.row === i && editing.field === f) {
                    return (
                      <td key={f} className="result-cell-editing">
                        <input
                          className="cell-editor"
                          value={editing.value}
                          autoFocus
                          spellCheck={false}
                          onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                          onBlur={() => {
                            void commitEdit(editing);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              void commitEdit(editing);
                            } else if (e.key === 'Escape') {
                              setEditing(null);
                            }
                          }}
                        />
                      </td>
                    );
                  }
                  return (
                    <td
                      key={f}
                      className={cellClass(i, f)}
                      onClick={() => setActiveCell({ row: i, field: f })}
                      onDoubleClick={() => {
                        if (!onCellEdit) return;
                        // NULL 单元格编辑框初始为空：与 cellText 撤销判断（改回即取消）对齐，
                        // 避免不改直接提交把 'NULL' 文本当字符串值写入数据库
                        // 待提交的单元格：编辑框回填待提交值（否则回车/失焦会把刚改的值改回原值）
                        const pending = pendingUpdateCells?.[`${i}:${f}`];
                        setEditing({
                          row: i,
                          field: f,
                          value:
                            pending !== undefined
                              ? pending.value
                              : row[f] === null || row[f] === undefined
                                ? ''
                                : formatText(row[f])
                        });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation(); // 单元格菜单优先，不冒泡到行菜单
                        setActiveCell({ row: i, field: f });
                        setCtxCell({ row: i, field: f, x: e.clientX, y: e.clientY });
                      }}
                    >
                      {formatCell(pendingUpdateCells?.[`${i}:${f}`]?.value ?? row[f])}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {result.rows.length > MAX_RENDER_ROWS && (
            <tr>
              <td
                className="result-truncated"
                colSpan={result.fields.length + 1}
                title="请缩小查询范围（加筛选/排序后重新执行）以查看全部数据"
              >
                已截断：仅显示前 {MAX_RENDER_ROWS} 行（共 {result.rows.length} 行），请缩小查询范围
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="db-affected">
        共 {result.rowCount} 行（{result.durationMs} ms）
      </div>

      {/* 列拖拽排序：幽灵列头 + 插入指示线（fixed 定位跟随鼠标，位置由 ref 直写，不触发重渲染） */}
      <div ref={ghostRef} className="result-col-ghost" style={{ display: 'none' }}>
        <span ref={ghostLabelRef} className="result-col-ghost-label" />
      </div>
      <div ref={dropLineRef} className="result-col-drop-line" />

      {/* 自定义字段提示：品牌风格浮层（位置由 ref 直写，不触发重渲染） */}
      {tip && (
        <div ref={tipRef} className="field-tooltip" style={{ left: 0, top: 0 }}>
          {tip.text}
        </div>
      )}

      {/* 单元格右键菜单 */}
      {ctxCell && (
        <div className="ctx-menu" style={{ left: ctxCell.x, top: ctxCell.y }}>
          <button className="ctx-menu-item" onClick={() => void copyCell()}>
            复制单元格值
          </button>
          <button className="ctx-menu-item" onClick={() => void copyRow()}>
            复制整行 (JSON)
          </button>
        </div>
      )}

      {/* 行右键菜单：复制 SQL / 生成请求 */}
      {rowMenu && (
        <div className="ctx-menu" style={{ left: rowMenu.x, top: rowMenu.y }}>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onRowAction?.(rowMenu.rowIndex, 'insert');
              setRowMenu(null);
            }}
          >
            复制 INSERT 语句
          </button>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onRowAction?.(rowMenu.rowIndex, 'update');
              setRowMenu(null);
            }}
          >
            复制 UPDATE 语句
          </button>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onRowAction?.(rowMenu.rowIndex, 'where');
              setRowMenu(null);
            }}
          >
            复制 WHERE 条件
          </button>
          <button
            className="ctx-menu-item"
            onClick={() => {
              onRowAction?.(rowMenu.rowIndex, 'api');
              setRowMenu(null);
            }}
          >
            生成 API 请求
          </button>
        </div>
      )}
    </div>
  );

  /** 提交单元格编辑（Enter / 失焦） */
  function commitEdit(edit: EditingState) {
    setEditing(null);
    if (onCellEdit) {
      void onCellEdit(edit.row, edit.field, edit.value);
    }
  }
}
