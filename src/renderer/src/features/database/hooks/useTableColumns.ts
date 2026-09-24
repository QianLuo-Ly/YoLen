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
  /** 表格容器 ref（拖拽定位 / 边缘自动滚动） */
  wrapRef: React.RefObject<HTMLDivElement | null>;
  /** 幽灵列头 ref（拖拽中跟随鼠标，ref 直写样式不触发重渲染） */
  ghostRef: React.RefObject<HTMLDivElement | null>;
  /** 幽灵列头内容 ref（字段名 + 主键标记） */
  ghostLabelRef: React.RefObject<HTMLSpanElement | null>;
  /** 插入指示线 ref（落点指示，ref 直写样式不触发重渲染） */
  dropLineRef: React.RefObject<HTMLDivElement | null>;
}

/** 拖拽启动的最小移动距离（px）：小于此距离视为点击（表头排序），不进入拖拽 */
const DRAG_THRESHOLD = 4;
/** 靠近表格容器左右边缘触发自动横向滚动的距离（px） */
const SCROLL_EDGE = 40;
/** 自动横向滚动步长（px/帧） */
const SCROLL_STEP = 16;

/**
 * 表格列管理：列宽拖拽调整 + 列顺序拖拽重排，均按表维度持久化到 localStorage。
 * 表结构变化时 displayOrder 自动派生（过滤消失列 + 追加新列），无需 effect 同步。
 *
 * 列顺序拖拽基于 Pointer Events 自研实现（替代原生 HTML5 DnD，提升跟手度）：
 * - 幽灵列头 + 插入指示线由 ref 直写 DOM，拖拽全程不触发 React 重渲染，大表也丝滑；
 * - 移动阈值判定区分「点击排序」与「拖拽」，互不干扰；
 * - 拖动到容器左右边缘时自动横向滚动，落点可跨出可见区。
 */
export function useTableColumns({
  fields,
  widthKey,
  wrapRef,
  ghostRef,
  ghostLabelRef,
  dropLineRef
}: TableColumnsOptions) {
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
  // 拖拽进行中的源列（控制源列置灰样式；只在拖拽开始/结束时变化）
  const [dragField, setDragField] = useState<string | null>(null);
  const resizingRef = useRef<{ field: string; startX: number; startW: number } | null>(null);
  // 拖拽内部状态（ref：pointermove 高频更新不触发渲染）
  const pointerDownRef = useRef<{
    x: number;
    y: number;
    field: string;
    colX: number;
    colY: number;
  } | null>(null);
  const dragActiveRef = useRef(false);
  const dropIndexRef = useRef<number | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const scrollRAFRef = useRef<number | null>(null);
  /** 活跃的 window 事件清理函数（拖拽/调宽挂监听时登记，卸载时统一移除，防中途卸载泄漏监听） */
  const activeCleanupRef = useRef<() => void>(() => {});
  /** 拖拽结束时置 true：紧随 pointerup 派发的 click 会被表头忽略（防误触发排序），下一轮事件循环恢复 */
  const wasDraggingRef = useRef(false);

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

  // 卸载时清理：拖拽/列宽调整中途卸载（如关闭标签页）必须移除 window 监听 + 停掉 rAF 滚动循环，
  // 否则 mousemove/pointermove 监听与滚动循环泄漏到全局（cleanup 逻辑经 ref 访问最新值）
  useEffect(() => {
    return () => {
      activeCleanupRef.current();
      if (scrollRAFRef.current != null) {
        cancelAnimationFrame(scrollRAFRef.current);
        scrollRAFRef.current = null;
      }
    };
  }, []);

  /** 列宽拖拽：按下手柄开始，mousemove 只更新本地宽度，松开时落盘一次 */
  const startResize = (e: React.MouseEvent, field: string) => {
    e.preventDefault();
    e.stopPropagation();
    const startW = colWidths[field] ?? 0;
    resizingRef.current = { field, startX: e.clientX, startW };
    /** 本次拖拽的最终宽度（mousemove 只更新它，不落盘） */
    let latestW: number | null = null;
    /**
     * 落盘推迟到鼠标松开 / 中途卸载：
     * 此前实现每次 mousemove 都 persistLocal，拖动一秒会触发 60~100 次写盘
     * （AGENTS.md §5.5 要求编辑持久化防抖）。
     */
    const persistWidth = () => {
      if (!widthKey || latestW == null) return;
      try {
        // 闭包内的 colWidths 为 mousedown 时刻快照；单字段拖拽场景下拼接结果正确
        persistLocal(
          `yolen.db.colwidths.${widthKey}`,
          JSON.stringify({ ...colWidths, [field]: latestW })
        );
      } catch {
        // 持久化失败不阻断
      }
    };
    const onMove = (ev: MouseEvent) => {
      const r = resizingRef.current;
      if (!r) return;
      const base = r.startW || 140;
      const w = Math.max(60, base + (ev.clientX - r.startX));
      latestW = w;
      setColWidths((prev) => {
        // updater 保持纯函数（React StrictMode 下会双执行），持久化移到拖拽结束
        const next = { ...prev, [r.field]: w };
        return next;
      });
    };
    const onUp = () => {
      resizingRef.current = null;
      persistWidth();
      activeCleanupRef.current = () => {};
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    // 登记卸载清理：中途卸载（组件销毁）时统一移除，并把已拖出的宽度落盘
    activeCleanupRef.current = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      persistWidth();
    };
  };

  /** 把幽灵列头移动到鼠标位置（ref 直写，无重渲染） */
  const moveGhost = (ev: { clientX: number; clientY: number }) => {
    const ghost = ghostRef.current;
    const pd = pointerDownRef.current;
    if (!ghost || !pd) return;
    ghost.style.transform = `translate(${ev.clientX - pd.colX}px, ${ev.clientY - pd.colY}px)`;
  };

  /** 依据鼠标 x 计算插入点（可精确到目标列前/后），插入指示线直写（无重渲染） */
  const updateDropLine = (ev: { clientX: number; clientY: number }) => {
    const wrap = wrapRef.current;
    const line = dropLineRef.current;
    const pd = pointerDownRef.current;
    if (!wrap || !line || !pd) return;
    const cols = Array.from(wrap.querySelectorAll<HTMLElement>('thead th[data-field]'));
    let lineX: number | null = null;
    let dropIdx: number | null = null;
    for (const th of cols) {
      const f = th.dataset.field as string;
      if (f === pd.field) continue; // 源列自身不参与落点判定
      const r = th.getBoundingClientRect();
      if (ev.clientX < r.left) {
        // 落在该列左侧 → 插到该列之前
        dropIdx = displayOrder.filter((x) => x !== pd.field).indexOf(f);
        lineX = r.left;
        break;
      }
      if (ev.clientX <= r.right) {
        // 落在该列内 → 按列中点分「前 / 后」
        const before = ev.clientX < (r.left + r.right) / 2;
        const rest = displayOrder.filter((x) => x !== pd.field);
        const base = rest.indexOf(f);
        dropIdx = before ? base : base + 1;
        lineX = before ? r.left : r.right;
        break;
      }
    }
    if (lineX == null) {
      // 落在所有列右侧 → 插入末尾
      const last = cols[cols.length - 1];
      if (last && ev.clientX > last.getBoundingClientRect().right) {
        dropIdx = displayOrder.filter((x) => x !== pd.field).length;
        lineX = last.getBoundingClientRect().right;
      }
    }
    if (lineX != null && dropIdx != null) {
      const wr = wrap.getBoundingClientRect();
      line.style.display = 'block';
      line.style.left = `${lineX}px`;
      line.style.top = `${wr.top}px`;
      line.style.height = `${wr.height}px`;
      dropIndexRef.current = dropIdx;
    } else {
      line.style.display = 'none';
      dropIndexRef.current = null;
    }
  };

  /** 自动横向滚动循环：鼠标停在容器边缘时持续滚动（rAF 驱动，滚动后重算落点） */
  const scrollTick = () => {
    const wrap = wrapRef.current;
    const last = lastPointerRef.current;
    if (!wrap || !last) return;
    const wr = wrap.getBoundingClientRect();
    let dx = 0;
    if (last.x > wr.right - SCROLL_EDGE && wrap.scrollLeft < wrap.scrollWidth - wrap.clientWidth) {
      dx = SCROLL_STEP;
    } else if (last.x < wr.left + SCROLL_EDGE && wrap.scrollLeft > 0) {
      dx = -SCROLL_STEP;
    }
    if (dx !== 0) {
      wrap.scrollLeft += dx;
      updateDropLine({ clientX: last.x, clientY: last.y });
    }
    scrollRAFRef.current = requestAnimationFrame(scrollTick);
  };

  const startScrollLoop = () => {
    if (scrollRAFRef.current == null) scrollRAFRef.current = requestAnimationFrame(scrollTick);
  };
  const stopScrollLoop = () => {
    if (scrollRAFRef.current != null) {
      cancelAnimationFrame(scrollRAFRef.current);
      scrollRAFRef.current = null;
    }
  };

  /** 表头 pointerdown：超过移动阈值进入拖拽排序，否则保持点击（排序）语义 */
  const onHeaderPointerDown = (e: React.PointerEvent, field: string) => {
    if (displayOrder.length <= 1) return;
    if (e.button !== 0) return; // 仅左键
    const wrap = wrapRef.current;
    if (!wrap) return;
    const thRect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    pointerDownRef.current = {
      x: e.clientX,
      y: e.clientY,
      field,
      colX: e.clientX - thRect.left,
      colY: e.clientY - thRect.top
    };
    dragActiveRef.current = false;
    dropIndexRef.current = null;

    const beginDrag = (ev: PointerEvent) => {
      const pd = pointerDownRef.current;
      if (!pd) return;
      dragActiveRef.current = true;
      setDragField(pd.field);
      wrap.classList.add('result-dragging');
      // 幽灵列头：拷贝源列宽 + 主键标记 + 字段名，立即定位到鼠标（不跳变）
      const ghost = ghostRef.current;
      const label = ghostLabelRef.current;
      if (ghost && label) {
        const srcTh = wrap.querySelector<HTMLElement>(
          `thead th[data-field="${CSS.escape(pd.field)}"]`
        );
        ghost.style.width = srcTh ? `${srcTh.offsetWidth}px` : '160px';
        label.innerHTML = '';
        if (srcTh) {
          const pk = srcTh.querySelector<HTMLElement>('.result-pk');
          if (pk) label.append(pk.cloneNode(true));
        }
        label.append(document.createTextNode(pd.field));
        ghost.style.display = 'block';
        moveGhost(ev);
      }
      updateDropLine(ev);
      lastPointerRef.current = { x: ev.clientX, y: ev.clientY };
      startScrollLoop();
    };

    const onMove = (ev: PointerEvent) => {
      const pd = pointerDownRef.current;
      if (!pd) return;
      lastPointerRef.current = { x: ev.clientX, y: ev.clientY };
      if (!dragActiveRef.current) {
        if (Math.hypot(ev.clientX - pd.x, ev.clientY - pd.y) < DRAG_THRESHOLD) return;
        beginDrag(ev);
        return;
      }
      moveGhost(ev);
      updateDropLine(ev);
    };

    const cleanup = () => {
      activeCleanupRef.current = () => {};
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onBlur);
    };

    const finish = () => {
      cleanup();
      pointerDownRef.current = null;
      dragActiveRef.current = false;
      lastPointerRef.current = null;
      stopScrollLoop();
      wrap.classList.remove('result-dragging');
      if (ghostRef.current) ghostRef.current.style.display = 'none';
      if (dropLineRef.current) dropLineRef.current.style.display = 'none';
    };

    const onUp = () => {
      const wasDrag = dragActiveRef.current;
      const pd = pointerDownRef.current;
      const idx = dropIndexRef.current;
      finish();
      if (!wasDrag) return;
      wasDraggingRef.current = true;
      setDragField(null);
      const from = pd?.field;
      if (from && idx != null) {
        // 基于当前显示顺序重排（displayOrder 已含最新字段集合，无并发更新源）
        const rest = displayOrder.filter((f) => f !== from);
        if (idx >= 0 && idx <= rest.length) {
          rest.splice(idx, 0, from);
          // 内容无变化（拖回原位）时不触发重渲染
          if (rest.join('\u0000') !== displayOrder.join('\u0000')) setColOrder(rest);
        }
      }
      // click 紧随 pointerup 派发：先放行本轮（表头 onClick 内跳过排序），下一轮恢复
      window.setTimeout(() => {
        wasDraggingRef.current = false;
      }, 0);
    };

    const onCancel = () => {
      finish();
      setDragField(null);
    };

    const onBlur = () => {
      // 拖出窗口（Electron 场景）松开鼠标收不到 pointerup：窗口失焦即取消，避免卡在拖拽态
      if (pointerDownRef.current) onCancel();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    // 登记卸载清理：中途卸载（组件销毁）时统一移除，防 pointermove 等监听泄漏
    activeCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onBlur);
    };
  };

  return {
    colWidths,
    displayOrder,
    dragField,
    wasDraggingRef,
    startResize,
    onHeaderPointerDown
  };
}
