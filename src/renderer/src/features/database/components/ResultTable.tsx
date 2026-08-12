import { useEffect, useMemo, useRef, useState } from 'react';
import type { DbFieldInfo, DbQueryResult } from '@shared/types';
import { KeyIcon } from '@/components/icons';
import { persistLocal } from '@/utils/persist';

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
  // 列宽：按表维度记忆（localStorage 持久化，重新打开保持）
  const [colWidths, setColWidths] = useState<Record<string, number>>(() => {
    if (!widthKey) return {};
    try {
      const raw = localStorage.getItem(`yolen.db.colwidths.${widthKey}`);
      return raw ? (JSON.parse(raw) as Record<string, number>) : {};
    } catch {
      return {};
    }
  });
  // 列顺序：初始为持久化顺序（无持久化则按查询字段序）；拖拽表头可重排；
  // 表结构变化时由下方 displayOrder 派生自适应（过滤消失列 + 追加新列），无需 effect 同步
  const [colOrder, setColOrder] = useState<string[] | null>(() => loadColOrder(result.fields, widthKey));
  // 拖拽列排序进行中状态（dragField 控制源列样式，dropTarget 控制插入指示线）
  const [dragField, setDragField] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragFieldRef = useRef<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const resizingRef = useRef<{ field: string; startX: number; startW: number } | null>(null);
  // 字段提示浮层 DOM（位置由 mousemove 直写，避免每帧 setState 重渲染大表）
  const tipRef = useRef<HTMLDivElement | null>(null);

  // 渲染列顺序：colOrder ∩ 当前字段 + 新字段追加末尾（表结构变化不错位、不丢列）
  const displayOrder = useMemo(() => {
    if (!colOrder) return result.fields;
    const kept = colOrder.filter((f) => result.fields.includes(f));
    for (const f of result.fields) {
      if (!kept.includes(f)) kept.push(f);
    }
    return kept.length > 0 ? kept : result.fields;
  }, [colOrder, result.fields]);

  // 列顺序持久化（与列宽记忆同维度：widthKey 提供时才写入）
  useEffect(() => {
    if (!widthKey) return;
    persistLocal(`yolen.db.colorder.${widthKey}`, JSON.stringify(displayOrder));
  }, [displayOrder, widthKey]);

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

  /** 列宽拖拽：按下手柄开始，mousemove 调整宽度 */
  const startResize = (e: React.MouseEvent, field: string) => {
    e.preventDefault();
    e.stopPropagation();
    const startW = colWidths[field] ?? 0;
    resizingRef.current = { field, startX: e.clientX, startW };
    const onMove = (ev: MouseEvent) => {
      const r = resizingRef.current;
      if (!r) return;
      const base = r.startW || 140;
      const w = Math.max(60, base + (ev.clientX - r.startX));
      setColWidths((prev) => {
        // updater 保持纯函数（React StrictMode 下会双执行），持久化移到外面
        const next = { ...prev, [r.field]: w };
        return next;
      });
      if (widthKey) {
        try {
          // 闭包内的 colWidths 为 mousedown 时刻快照；单字段拖拽场景下拼接结果正确
          persistLocal(
            `yolen.db.colwidths.${widthKey}`,
            JSON.stringify({ ...colWidths, [r.field]: w })
          );
        } catch {
          // 持久化失败不阻断
        }
      }
    };
    const onUp = () => {
      resizingRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  /** 表头拖拽排序：dragstart 记录源列，drop 到目标列前 */
  const startColDrag = (e: React.DragEvent, field: string) => {
    dragFieldRef.current = field;
    setDragField(field);
    e.dataTransfer.effectAllowed = 'move';
    try {
      // 写入 dataTransfer 才会显示拖拽光标（Chromium 行为）
      e.dataTransfer.setData('text/plain', field);
    } catch {
      // 写入失败不影响拖拽
    }
  };

  /** 拖拽悬停：允许放置，否则浏览器显示禁止光标 */
  const allowColDrop = (e: React.DragEvent) => {
    if (dragFieldRef.current == null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  };

  const endColDrag = () => {
    dragFieldRef.current = null;
    setDragField(null);
    setDropTarget(null);
  };

  /** 放置：把源列插到目标列之前 */
  const dropColDrag = (e: React.DragEvent, targetField: string) => {
    e.preventDefault();
    const from = dragFieldRef.current;
    endColDrag();
    if (!from || from === targetField) return;
    // 基于当前显示顺序重排（displayOrder 已含最新字段集合，无并发更新源）
    const next = displayOrder.filter((f) => f !== from);
    const idx = next.indexOf(targetField);
    if (idx >= 0) next.splice(idx, 0, from);
    setColOrder(next);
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
    <div className="result-table-wrap" onDragOver={allowColDrop}>
      <table className="result-table">
        <thead>
          <tr>
            {/* 行号列（DataGrip 风格） */}
            <th className="result-row-num result-row-num-head" />
            {displayOrder.map((f) => {
              const info = fieldsInfo?.[f];
              const active = sort?.col === f;
              const draggableCol = displayOrder.length > 1;
              const isDropTarget = dropTarget === f && dragField !== null && dragField !== f;
              const cls =
                `${onSort ? 'result-th-sortable' : ''}` +
                `${draggableCol ? ' result-th-draggable' : ''}` +
                `${dragField === f ? ' result-th-dragging' : ''}` +
                `${isDropTarget ? ' result-th-drop-target' : ''}`;
              return (
                <th
                  key={f}
                  className={cls.trim() || undefined}
                  style={colWidths[f] ? { width: colWidths[f] } : undefined}
                  tabIndex={onSort ? 0 : undefined}
                  role={onSort ? 'button' : undefined}
                  aria-sort={active ? (sort.dir === 'ASC' ? 'ascending' : 'descending') : 'none'}
                  draggable={draggableCol}
                  onDragStart={(e) => startColDrag(e, f)}
                  onDragOver={(e) => {
                    if (dragFieldRef.current == null) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dropTarget !== f) setDropTarget(f);
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                    if (dropTarget === f) setDropTarget(null);
                  }}
                  onDrop={(e) => dropColDrag(e, f)}
                  onDragEnd={endColDrag}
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
                    onMouseDown={(e) => startResize(e, f)}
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
              {displayOrder.map((f, idx) => {
                const info = fieldsInfo?.[f];
                const autoInc = info?.isAutoIncrement === true;
                // 光标聚焦到第一个可编辑字段（自增列禁用，跳过）
                const firstEditable = displayOrder.findIndex(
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
                {displayOrder.map((f) => {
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

/** 单元格渲染：按值类型着色（NULL 灰斜 / 数字蓝 / 日期暖黄 / 布尔 / JSON） */
function formatCell(value: unknown): React.ReactNode {
  if (value === null || value === undefined) {
    return <span className="cell-null">NULL</span>;
  }
  if (typeof value === 'number') {
    return <span className="cell-number">{value}</span>;
  }
  if (typeof value === 'boolean') {
    return <span className="cell-boolean">{String(value)}</span>;
  }
  if (typeof value === 'object') {
    return <span className="cell-json">{JSON.stringify(value)}</span>;
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return <span className="cell-date">{s}</span>;
  }
  return s;
}

/** 单元格文本（编辑输入初始化用） */
function formatText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 字段悬停提示：注释 + 主键类型 + 字段类型 */
function fieldTip(info?: DbFieldInfo, primaryCount = 0): string | undefined {
  if (!info) return undefined;
  const parts: string[] = [];
  if (info.comment) parts.push(info.comment);
  if (info.isPrimary) {
    parts.push(
      primaryCount > 1
        ? `联合主键 · 第 ${info.primaryOrder ?? 1} 列（共 ${primaryCount} 列）`
        : '主键'
    );
  }
  if (info.type) parts.push(`类型：${info.type}`);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** 读取持久化列顺序：过滤已不存在的字段，新字段追加末尾；无持久化 / 解析失败回退查询字段序 */
function loadColOrder(fields: string[], widthKey?: string): string[] {
  if (!widthKey) return fields;
  try {
    const raw = localStorage.getItem(`yolen.db.colorder.${widthKey}`);
    if (!raw) return fields;
    const saved = JSON.parse(raw) as unknown;
    if (!Array.isArray(saved)) return fields;
    const kept = saved.filter((f): f is string => typeof f === 'string' && fields.includes(f));
    for (const f of fields) {
      if (!kept.includes(f)) kept.push(f);
    }
    return kept.length > 0 ? kept : fields;
  } catch {
    return fields;
  }
}
