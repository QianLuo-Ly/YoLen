import { useEffect, useRef, useState } from 'react';
import type { DbFieldInfo, DbQueryResult } from '@shared/types';
import { KeyIcon } from '@/components/icons';
import { useTableColumns } from '../hooks/useTableColumns';
import { fieldTip, formatCell, formatText } from './cellFormat';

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
  pendingUpdateCells?: Record<string, { value: string }>;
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
  pendingUpdateCells
}: Props) {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [ctxCell, setCtxCell] = useState<CtxCellState | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  // 列宽/列序/拖拽排序：useTableColumns 管理（hooks/useTableColumns.ts，按表维度持久化）
  const columns = useTableColumns({ fields: result.fields, widthKey });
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
    try {
      if (ctxCell && result.rows[ctxCell.row]) {
        await navigator.clipboard.writeText(formatText(result.rows[ctxCell.row][ctxCell.field]));
      }
    } catch {
      // 剪贴板不可用时忽略
    }
    setCtxCell(null);
  };

  const copyRow = async () => {
    try {
      if (ctxCell && result.rows[ctxCell.row]) {
        await navigator.clipboard.writeText(JSON.stringify(result.rows[ctxCell.row], null, 2));
      }
    } catch {
      // 剪贴板不可用时忽略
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
    <div className="result-table-wrap" onDragOver={columns.allowColDrop}>
      <table className="result-table">
        <thead>
          <tr>
            {/* 行号列（DataGrip 风格） */}
            <th className="result-row-num result-row-num-head" />
            {columns.displayOrder.map((f) => {
              const info = fieldsInfo?.[f];
              const active = sort?.col === f;
              const draggableCol = columns.displayOrder.length > 1;
              const isDropTarget =
                columns.dropTarget === f && columns.dragField !== null && columns.dragField !== f;
              const cls =
                `${onSort ? 'result-th-sortable' : ''}` +
                `${draggableCol ? ' result-th-draggable' : ''}` +
                `${columns.dragField === f ? ' result-th-dragging' : ''}` +
                `${isDropTarget ? ' result-th-drop-target' : ''}`;
              return (
                <th
                  key={f}
                  className={cls.trim() || undefined}
                  style={columns.colWidths[f] ? { width: columns.colWidths[f] } : undefined}
                  tabIndex={onSort ? 0 : undefined}
                  role={onSort ? 'button' : undefined}
                  aria-sort={active ? (sort.dir === 'ASC' ? 'ascending' : 'descending') : 'none'}
                  draggable={draggableCol}
                  onDragStart={(e) => columns.startColDrag(e, f)}
                  onDragOver={(e) => {
                    if (columns.dragFieldRef.current == null) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (columns.dropTarget !== f) columns.setDropTarget(f);
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                    if (columns.dropTarget === f) columns.setDropTarget(null);
                  }}
                  onDrop={(e) => columns.dropColDrag(e, f)}
                  onDragEnd={columns.endColDrag}
                  onMouseEnter={(e) => {
                    const text = fieldTip(info, primaryCount);
                    if (text) showTip(e, text);
                  }}
                  onMouseMove={moveTip}
                  onMouseLeave={hideTip}
                  onClick={() => onSort?.(f)}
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
                    onClick={(e) => e.stopPropagation()}
                    onDragStart={(e) => {
                      // 调整列宽时不触发列拖拽排序
                      e.stopPropagation();
                      e.preventDefault();
                    }}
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
                      className={
                        pendingUpdateCells?.[`${i}:${f}`] !== undefined
                          ? 'result-cell-pending-update'
                          : onCellEdit
                            ? 'result-cell-editable'
                            : undefined
                      }
                      onDoubleClick={() => {
                        if (!onCellEdit) return;
                        // NULL 单元格编辑框初始为空：与 cellText 撤销判断（改回即取消）对齐，
                        // 避免不改直接提交把 'NULL' 文本当字符串值写入数据库
                        setEditing({
                          row: i,
                          field: f,
                          value:
                            row[f] === null || row[f] === undefined ? '' : formatText(row[f])
                        });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation(); // 单元格菜单优先，不冒泡到行菜单
                        setCtxCell({ row: i, field: f, x: e.clientX, y: e.clientY });
                      }}
                    >
                      {formatCell(pendingUpdateCells?.[`${i}:${f}`] ?? row[f])}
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
