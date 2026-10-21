import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DbQueryResult } from '@shared/types';
import { fluxMeasurementPreview } from '@shared/utils';
import { ResultTable } from '../table/ResultTable';
import { ExportModal } from '../modals/ExportModal';
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSep } from '@/components/ui/Toolbar';
import { DownloadIcon, RefreshIcon, StopIcon, TableIcon } from '@/components/icons/index';
import { ensureConnected, loadConnection } from '../../store';
import { useQueryCancel } from '../../hooks/useQueryCancel';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';
import { pivotFluxRows, FLUX_SYSTEM_COLUMNS } from '../../utils/fluxPivot';

interface Props {
  connectionId: string;
  /** Bucket（树形 db 节点名） */
  database: string;
  /** Measurement（树形表节点名） */
  table: string;
}

/** 每个 series 取最近条数（Flux limit 为 per-table 语义；全局行数上限由主进程 QUERY_ROW_LIMIT 兜底） */
const PER_SERIES_LIMIT = 100;

/** 时间范围选项（value 为 Flux range 起始表达式，须通过 FLUX_RANGE_START_RE 白名单） */
const RANGE_OPTIONS: Array<{ label: string; value: string }> = [
  { label: '最近 1 小时', value: '-1h' },
  { label: '最近 24 小时', value: '-24h' },
  { label: '最近 7 天', value: '-7d' },
  { label: '最近 30 天', value: '-30d' },
  // 「全部」= range(start: 0)，服务端需扫描整桶后再排序，数据量大时明显更慢（有 30s 超时兜底）
  { label: '全部（较慢）', value: '0' }
];

/** 视图形态：宽表（每 field 一列，对齐 InfluxDB 官方 UI）/ 原始行（annotated CSV 原样） */
type ViewMode = 'wide' | 'raw';

/** 标签筛选选项上限（tag 值可能极多，如每台主机名一个；超出时下拉不再扩充） */
const TAG_CHOICE_LIMIT = 50;

/**
 * 从结果行收集 tag 值（`_` 前缀是 Flux 系统列；`table` 是 annotated CSV 的表序号列——
 * 漏排会让下拉提供「table = 0」，选中拼出 `r.table == "0"` 的 long/string 类型错误）。
 * 只用于「把视图缩窄到单个 series」，因此取当前结果里出现过的值即可。
 */
function collectTagChoices(rows: Record<string, unknown>[]): Array<{ tag: string; value: string }> {
  const seen = new Set<string>();
  const out: Array<{ tag: string; value: string }> = [];
  for (const r of rows) {
    for (const [k, v] of Object.entries(r)) {
      if (
        k.startsWith('_') ||
        FLUX_SYSTEM_COLUMNS.has(k) ||
        v === null ||
        v === undefined ||
        v === ''
      )
        continue;
      const value = String(v);
      const key = `${k}\u0000${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ tag: k, value });
      if (out.length >= TAG_CHOICE_LIMIT) return out;
    }
  }
  return out;
}

/**
 * Measurement 数据预览视图（InfluxDB 专用，family=ts 只读）：
 * 双击树形 Measurement 节点打开，按时间范围展示每个 series 最近 N 条数据点。
 *
 * 默认宽表视图：Flux 的 long 格式（`_value` 一列混装所有字段）在人眼看起来是
 * 「同一时刻散成多行」，宽表把字段展开成列后时序走势才可读；原始行视图保留
 * annotated CSV 原样（排查 tag / 字段类型时用）。
 */
export function MeasurementView({ connectionId, database, table }: Props) {
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [range, setRange] = useState('-24h');
  /** 标签筛选：缩窄到单个 series（如 host=a）；null = 全部 series */
  const [tagFilter, setTagFilter] = useState<{ tag: string; value: string } | null>(null);
  /** 标签筛选项（来自未筛选结果；筛选后不覆盖，否则切不回其他值） */
  const [tagChoices, setTagChoices] = useState<Array<{ tag: string; value: string }>>([]);
  const [view, setView] = useState<ViewMode>('wide');
  const [exportOpen, setExportOpen] = useState(false);
  const [ready, setReady] = useState(false);
  // 查询代际号：换范围 / 刷新时使飞行中结果作废（防旧范围数据覆盖新状态）
  const genRef = useRef(0);

  const queryOwner = `table:${connectionId}:${database}::${table}`;
  const { canCancel, cancel: cancelQuery } = useQueryCancel(
    connectionId,
    loadConnection(connectionId)?.kind,
    queryOwner
  );
  const running = refreshing;

  const runQuery = useCallback(
    async (start: string) => {
      const flux = fluxMeasurementPreview(
        database,
        table,
        start,
        PER_SERIES_LIMIT,
        tagFilter ?? undefined
      );
      return window.yolen.queryDb(connectionId, flux, undefined, { cancelKey: queryOwner });
    },
    [connectionId, database, table, queryOwner, tagFilter]
  );

  // 确保连接：已建立直接就绪；未建立自动连接（对齐 TableDataView 的双击即用体验）
  useEffect(() => {
    let cancelled = false;
    window.yolen
      .isDbConnected(connectionId)
      .then((connected) => {
        if (!cancelled) setReady(connected);
        if (!connected)
          void ensureConnected(connectionId).then((res) => {
            if (cancelled) return;
            if (res.ok) setReady(true);
            else setError(res.error ?? '自动连接失败，请在面板中手动连接');
          });
      })
      .catch(() => {
        if (!cancelled)
          void ensureConnected(connectionId).then((res) => {
            if (cancelled) return;
            if (res.ok) setReady(true);
            else setError(res.error ?? '自动连接失败，请在面板中手动连接');
          });
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  // 查询数据（连接就绪后；时间范围变化时重查）
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const gen = ++genRef.current;
    const load = async () => {
      setRefreshing(true);
      try {
        const res = await runQuery(range);
        if (cancelled || gen !== genRef.current) return;
        // 中断不覆盖已有结果：cancel 已由 handleCancel 提示，清空表格反而丢失上一次的数据
        if (res.cancelled) return;
        // 筛选项只从「未筛选结果」收集：筛选后的结果集变小，用它更新会导致切不回其他值
        if (!tagFilter) setTagChoices(collectTagChoices(res.rows));
        setResult(res);
        setError(res.ok ? null : (res.error ?? '查询失败'));
      } catch (e) {
        if (!cancelled && gen === genRef.current) setError(messageOf(e));
      } finally {
        if (!cancelled && gen === genRef.current) setRefreshing(false);
      }
    };
    void Promise.resolve().then(load);
    return () => {
      cancelled = true;
    };
  }, [ready, range, runQuery, tagFilter]);

  const handleRefresh = useCallback(async () => {
    const gen = ++genRef.current;
    setRefreshing(true);
    try {
      const res = await runQuery(range);
      if (gen !== genRef.current) return;
      if (res.cancelled) return;
      setResult(res);
      setError(res.ok ? null : (res.error ?? '查询失败'));
    } catch (e) {
      if (gen === genRef.current) setError(messageOf(e));
    } finally {
      // 同 gen 判断：刷新途中切换时间范围会启动新查询，旧刷新的收尾不得清掉新查询的进行中状态
      if (gen === genRef.current) setRefreshing(false);
    }
  }, [range, runQuery]);

  const handleCancel = async () => {
    const res = await cancelQuery();
    if (res.ok) showToast('已中断查询');
    else showToast(res.error ?? '取消失败', 'error');
  };

  // 透视结果：结果非 Flux 形状（无 _field）时返回 null，此时不展示视图切换
  const pivot = useMemo(
    () => (result?.ok && !result.cancelled ? pivotFluxRows(result.rows) : null),
    [result]
  );
  const wide = view === 'wide' && pivot !== null;
  // 导出与表格共用同一份「当前所见」数据（宽表导出宽表，原始导出原始）
  const shown = useMemo<DbQueryResult | null>(() => {
    if (!result) return null;
    if (!wide || !pivot) return result;
    return { ...result, fields: pivot.fields, rows: pivot.rows, rowCount: pivot.rows.length };
  }, [result, wide, pivot]);

  const isEmpty = !!result && result.ok && !result.cancelled && result.rows.length === 0;

  return (
    <div className="table-view">
      <Toolbar>
        <ToolbarGroup>
          <span className="setting-field-label">时间范围</span>
          <select
            className="text-input sql-console-db"
            value={range}
            onChange={(e) => {
              setRange(e.target.value);
              setError(null);
            }}
          >
            {RANGE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {/* 标签筛选：一个 measurement 常混着上百个 series（主机/实例），缩窄到单个才看得清 */}
          {tagChoices.length > 0 && (
            <>
              <span className="setting-field-label">标签</span>
              <select
                className="text-input sql-console-db"
                aria-label="标签筛选"
                value={tagFilter ? JSON.stringify([tagFilter.tag, tagFilter.value]) : ''}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (!raw) {
                    setTagFilter(null);
                    return;
                  }
                  try {
                    const [tag, value] = JSON.parse(raw) as [string, string];
                    setTagFilter({ tag, value });
                  } catch {
                    setTagFilter(null);
                  }
                }}
              >
                <option value="">全部 series</option>
                {tagChoices.map((c) => (
                  <option key={`${c.tag}=${c.value}`} value={JSON.stringify([c.tag, c.value])}>
                    {c.tag} = {c.value}
                  </option>
                ))}
              </select>
            </>
          )}
          <ToolbarButton
            icon={RefreshIcon}
            title="刷新"
            disabled={running}
            onClick={() => void handleRefresh()}
          />
          {running && canCancel && (
            <ToolbarButton
              icon={StopIcon}
              variant="danger"
              title="中断查询"
              onClick={() => void handleCancel()}
            />
          )}
        </ToolbarGroup>
        <ToolbarSep />
        <ToolbarGroup>
          {pivot && (
            <ToolbarButton
              icon={TableIcon}
              title={
                wide ? '切换为原始行视图（annotated CSV 原样）' : '切换为宽表视图（每字段一列）'
              }
              label={wide ? '宽表' : '原始行'}
              variant={wide ? 'active' : 'default'}
              onClick={() => setView(wide ? 'raw' : 'wide')}
            />
          )}
          <ToolbarButton
            icon={DownloadIcon}
            title="导出查询结果（CSV / JSON）"
            disabled={!shown || shown.rows.length === 0}
            onClick={() => setExportOpen(true)}
          />
        </ToolbarGroup>
        <span className="sql-console-hint">
          只读预览 · 每 series 最新 {PER_SERIES_LIMIT} 条 · _time 为 UTC（RFC3339）
        </span>
      </Toolbar>

      {/* 字段 / 标签概览：不额外请求，直接由结果推导，省去「这表有哪些字段」的试错 */}
      {pivot && (
        <div className="sql-console-note">
          {pivot.valueFields.length > 0 && (
            <>
              字段（{pivot.valueFields.length}）：{summarize(pivot.valueFields)}
            </>
          )}
          {pivot.tagFields.length > 0 && (
            <>
              {' · '}
              标签（{pivot.tagFields.length}）：{summarize(pivot.tagFields)}
            </>
          )}
        </div>
      )}

      {error && <div className="db-error">{error}</div>}

      {isEmpty && (
        <div className="sql-console-note">
          {tagFilter ? (
            <>
              标签 {tagFilter.tag} = {tagFilter.value} 在所选时间范围内没有数据点。可换更长的
              时间范围，或把标签筛选切回「全部 series」。
            </>
          ) : (
            <>
              所选时间范围内没有数据点。若确认库里有数据，可换更长的时间范围，或用 Flux
              控制台确认时间戳（时序库的时间是写入时刻，不是业务时间）。
            </>
          )}
        </div>
      )}

      {result && !isEmpty && (
        <>
          {result.hasMore && (
            <div className="sql-console-note">
              结果超过 1000 行，已截断显示前 {result.rowCount} 行（精确查询请用 Flux 控制台加 limit
              / 窗口约束）
            </div>
          )}
          {shown && (
            <ResultTable
              result={shown}
              widthKey={`measurement|${connectionId}|${database}|${table}|${wide ? 'wide' : 'raw'}`}
            />
          )}
        </>
      )}

      {exportOpen && shown && (
        <ExportModal
          result={shown}
          database={database}
          table={table}
          title={`${database} / ${table}`}
          kind="influxdb"
          formats={['csv', 'json']}
          onClose={() => setExportOpen(false)}
        />
      )}
    </div>
  );
}

/** 名称列表概述：超过 6 个只列前 6 个 + 总数（工具栏下方单行，不换行挤占表格高度） */
function summarize(names: string[]): string {
  return names.length <= 6
    ? names.join('、')
    : `${names.slice(0, 6).join('、')} 等 ${names.length} 个`;
}
