import { useEffect, useMemo, useRef, useState } from 'react';
import { persistLocal } from '@/utils/persist';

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

interface TableColumnsOptions {
  /** 查询结果字段（列）名列表 */
  fields: string[];
  /** 列宽/列序记忆键（按表维度持久化到 localStorage；不提供则不做持久化与拖拽排序） */
  widthKey?: string;
}

/**
 * 表格列管理：列宽拖拽调整 + 列顺序拖拽重排，均按表维度持久化到 localStorage。
 * 表结构变化时 displayOrder 自动派生（过滤消失列 + 追加新列），无需 effect 同步。
 */
export function useTableColumns({ fields, widthKey }: TableColumnsOptions) {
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
  const [colOrder, setColOrder] = useState<string[] | null>(() => loadColOrder(fields, widthKey));
  // 拖拽列排序进行中状态（dragField 控制源列样式，dropTarget 控制插入指示线）
  const [dragField, setDragField] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragFieldRef = useRef<string | null>(null);
  const resizingRef = useRef<{ field: string; startX: number; startW: number } | null>(null);

  // 渲染列顺序：colOrder ∩ 当前字段 + 新字段追加末尾（表结构变化不错位、不丢列）
  const displayOrder = useMemo(() => {
    if (!colOrder) return fields;
    const kept = colOrder.filter((f) => fields.includes(f));
    for (const f of fields) {
      if (!kept.includes(f)) kept.push(f);
    }
    return kept.length > 0 ? kept : fields;
  }, [colOrder, fields]);

  // 列顺序持久化（与列宽记忆同维度：widthKey 提供时才写入）
  useEffect(() => {
    if (!widthKey) return;
    persistLocal(`yolen.db.colorder.${widthKey}`, JSON.stringify(displayOrder));
  }, [displayOrder, widthKey]);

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

  return {
    colWidths,
    displayOrder,
    dragField,
    dropTarget,
    setDropTarget,
    dragFieldRef,
    startResize,
    startColDrag,
    allowColDrop,
    endColDrag,
    dropColDrag
  };
}
