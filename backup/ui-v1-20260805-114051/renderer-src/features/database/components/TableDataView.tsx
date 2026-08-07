import { useCallback, useEffect, useState } from 'react';
import type { DbFieldInfo, DbKind, DbQueryResult } from '@shared/types';
import { ResultTable, type RowAction } from './ResultTable';
import { AddRowModal } from './AddRowModal';
import { DdlModal } from './DdlModal';
import { ExportModal } from './ExportModal';
import { QueryModal } from './QueryModal';
import { Modal } from '@/components/ui/Modal';
import { CodeIcon, CopyIcon, DownloadIcon, LinkIcon, MoreIcon, PlusIcon, RefreshIcon, TerminalIcon, TrashIcon } from '@/components/icons';
import { buildDeleteSql, cellText, quoteIdent, sqlLiteral, tableRef } from './sql';
import { createBlankRequest, saveRequest } from '@/features/api-client/store';
import { OPEN_API_REQUEST_EVENT } from '@/features/types';
import { getCurrentConnectionId, loadConnection, setCurrentConnectionId } from '../store';

interface Props {
  connectionId: string;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
}

const PAGE_SIZE = 200;

/** 根据数据库类型拼接查询 SQL（支持排序、筛选与分页） */
function buildSelectSql(
  kind: DbKind,
  database: string,
  table: string,
  schema: string,
  sort: { col: string; dir: 'ASC' | 'DESC' } | null,
  offset: number,
  where = ''
): string {
  const parts = [`SELECT * FROM ${tableRef(kind, database, table, schema)}`];
  const w = where.trim();
  if (w) {
    parts.push(`WHERE ${w}`);
  }
  if (sort) {
    parts.push(`ORDER BY ${quoteIdent(kind, sort.col)} ${sort.dir}`);
  }
  parts.push(`LIMIT ${PAGE_SIZE} OFFSET ${offset}`);
  return parts.join(' ');
}

/**
 * 表数据视图：双击表后打开。
 * 若该连接尚未建立，自动连接（无需先回面板点「连接」），连接成功后在右侧展示表数据。
 * 工具栏：刷新 / 新增数据 / 删除选中行。
 */
export function TableDataView({ connectionId, database, schema = '', table }: Props) {
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  // 表字段元数据（名称 → 类型/注释），用于表头悬停提示
  const [fieldsInfo, setFieldsInfo] = useState<Record<string, DbFieldInfo>>({});
  // 分页与排序状态
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sort, setSort] = useState<{ col: string; dir: 'ASC' | 'DESC' } | null>(null);
  // 筛选条件（WHERE 片段，回车提交后才执行查询）
  const [filter, setFilter] = useState('');
  // 筛选输入框草稿（本地值，回车才提交到 filter）
  const [filterDraft, setFilterDraft] = useState('');
  // DDL 弹窗状态（点击按钮时拉取建表语句）
  const [ddlOpen, setDdlOpen] = useState(false);
  const [ddl, setDdl] = useState<{ sql: string; error?: string } | null>(null);
  const [ddlLoading, setDdlLoading] = useState(false);
  // 删除确认弹窗
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  // 导出弹窗
  const [exportOpen, setExportOpen] = useState(false);
  // SQL 查询弹窗
  const [queryOpen, setQueryOpen] = useState(false);
  // 复制反馈提示（短暂显示后自动消失）
  const [notice, setNotice] = useState<string | null>(null);
  // 初始即判断是否已连接（惰性初始化，避免 effect 内同步 setState）
  const [ready, setReady] = useState(() => getCurrentConnectionId() === connectionId);

  const connection = loadConnection(connectionId);
  const kind = connection?.kind ?? 'mysql';

  const query = useCallback(
    async (sql: string) => {
      return window.yolen.queryDb(connectionId, sql);
    },
    [connectionId]
  );

  // 确保连接：未连接则自动连接；连接成功后置 ready 触发查询
  useEffect(() => {
    let cancelled = false;

    if (getCurrentConnectionId() === connectionId) return;
    const config = loadConnection(connectionId);
    if (!config) {
      setError('连接配置不存在，请先在数据库模块创建连接');
      return;
    }

    setConnecting(true);
    window.yolen
      .connectDb(config)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setCurrentConnectionId(connectionId);
          setReady(true);
        } else {
          setError(res.error ?? '自动连接失败，请在面板中手动连接');
        }
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setConnecting(false);
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  // 查询表数据（连接就绪后；排序变化时重置到第一页）
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    query(buildSelectSql(kind, database, table, schema, sort, 0, filter))
      .then((res) => {
        if (cancelled) return;
        setResult(res);
        setError(res.ok ? null : (res.error ?? '查询失败'));
        setHasMore(res.ok && res.rows.length >= PAGE_SIZE);
        setOffset(0);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [ready, connectionId, kind, database, table, sort, filter, query]);

  // 懒加载字段元数据（类型 / 注释），用于表头悬停提示
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    window.yolen
      .listDbFields(connectionId, database, table, schema)
      .then((res) => {
        if (cancelled || !res.ok) return;
        const map: Record<string, DbFieldInfo> = {};
        res.fields.forEach((f) => {
          map[f.name] = f;
        });
        setFieldsInfo(map);
      })
      .catch(() => {
        // 字段元数据获取失败不影响数据展示
      });
    return () => {
      cancelled = true;
    };
  }, [ready, connectionId, database, table]);

  // 复制反馈自动消失
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 2000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await query(buildSelectSql(kind, database, table, schema, sort, 0, filter));
      setResult(res);
      setError(res.ok ? null : (res.error ?? '查询失败'));
      setHasMore(res.ok && res.rows.length >= PAGE_SIZE);
      setOffset(0);
      setSelectedRows(new Set());
    } finally {
      setRefreshing(false);
    }
  }, [query, kind, database, table, sort, filter]);

  /** 加载更多：追加下一页数据 */
  const handleLoadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const next = offset + PAGE_SIZE;
      const res = await query(buildSelectSql(kind, database, table, schema, sort, next, filter));
      if (res.ok) {
        setResult((prev) =>
          prev
            ? {
                ...res,
                rows: [...prev.rows, ...res.rows],
                rowCount: prev.rowCount + res.rowCount
              }
            : res
        );
        setHasMore(res.rows.length >= PAGE_SIZE);
        setOffset(next);
      } else {
        setError(res.error ?? '加载更多失败');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoadingMore(false);
    }
  };

  /** 点击表头排序：无排序 → ASC → DESC → 取消 */
  const handleSort = useCallback((col: string) => {
    setSort((prev) => {
      if (!prev || prev.col !== col) return { col, dir: 'ASC' };
      if (prev.dir === 'ASC') return { col, dir: 'DESC' };
      return null;
    });
  }, []);

  const toggleRow = useCallback((index: number) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }, []);

  /** 主键列（按主键顺序）；无主键返回 undefined */
  const primaryCols = useCallback((): string[] | undefined => {
    const cols = fieldsInfo
      ? Object.values(fieldsInfo)
          .filter((f) => f.isPrimary)
          .sort((a, b) => (a.primaryOrder ?? 0) - (b.primaryOrder ?? 0))
          .map((f) => f.name)
      : [];
    return cols.length > 0 ? cols : undefined;
  }, [fieldsInfo]);

  /** 单元格编辑保存：UPDATE ... SET col = 新值 WHERE 主键/整行 */
  const handleCellEdit = async (rowIndex: number, field: string, value: string) => {
    if (!result) return;
    const row = result.rows[rowIndex];
    if (!row) return;
    const pk = primaryCols();
    const where = (pk ?? result.fields)
      .map((f) => {
        const v = row[f];
        if (v === null || v === undefined) {
          return `${quoteIdent(kind, f)} IS NULL`;
        }
        return `${quoteIdent(kind, f)} = ${sqlLiteral(kind, v)}`;
      })
      .join(' AND ');
    const sql = `UPDATE ${tableRef(kind, database, table, schema)} SET ${quoteIdent(kind, field)} = ${sqlLiteral(kind, value)} WHERE ${where}`;
    try {
      const res = await query(sql);
      if (res.ok) {
        await handleRefresh();
      } else {
        setError(res.error ?? '更新失败');
      }
    } catch (e) {
      setError(String(e));
    }
  };

  /** 删除选中行：优先按主键列定位（无主键回退整行等值） */
  const handleDelete = async () => {
    if (!result || selectedRows.size === 0) return;
    setDeleting(true);
    setError(null);
    try {
      const pk = primaryCols();
      let lastError: string | null = null;
      for (const idx of selectedRows) {
        const row = result.rows[idx];
        if (!row) continue;
        const sql = buildDeleteSql(kind, database, table, result.fields, row, pk);
        const res = await query(sql);
        if (!res.ok) {
          lastError = res.error ?? `删除第 ${idx + 1} 行失败`;
          break;
        }
      }
      if (lastError) {
        setError(lastError);
      } else {
        await handleRefresh();
      }
    } finally {
      setDeleting(false);
    }
  };

  /** 打开 DDL 弹窗并拉取建表语句 */
  const handleOpenDdl = async () => {
    setDdlOpen(true);
    setDdlLoading(true);
    setDdl(null);
    try {
      const res = await window.yolen.getDbDdl(connectionId, database, table, schema);
      setDdl({ sql: res.sql, error: res.error });
    } catch (e) {
      setDdl({ sql: '', error: String(e) });
    } finally {
      setDdlLoading(false);
    }
  };

  /**
   * 按行生成 API 请求（跨模块联动）：
   * 有主键时生成按主键查询单条的 GET；无主键/未选中单行时生成列表 GET。
   */
  const buildApiRequest = (row?: Record<string, unknown>) => {
    const pk = primaryCols();
    let url = `http://localhost:3000/api/${table}`;
    let name = `GET ${table}`;
    if (pk && row) {
      const pkPath = pk.map((c) => encodeURIComponent(cellText(row[c]))).join('/');
      url = `${url}/${pkPath}`;
      name = `GET ${table}/${pkPath}`;
    }
    const req = createBlankRequest('http', { name, method: 'GET', url });
    saveRequest(req);
    window.dispatchEvent(new CustomEvent(OPEN_API_REQUEST_EVENT, { detail: req.id }));
  };

  /** 工具栏「生成 API 请求」：选中单行且有主键 → 单条查询；否则列表查询 */
  const handleToApi = () => {
    if (!result) return;
    const pk = primaryCols();
    const row = pk && selectedRows.size === 1 ? result.rows[[...selectedRows][0]] : undefined;
    buildApiRequest(row);
  };

  /** 行右键操作：复制 INSERT / UPDATE / WHERE SQL，或生成 API 请求 */
  const handleRowAction = async (rowIndex: number, action: RowAction) => {
    if (!result) return;
    const row = result.rows[rowIndex];
    if (!row) return;
    if (action === 'api') {
      buildApiRequest(row);
      return;
    }
    const pk = primaryCols();
    const targetCols = pk && pk.length > 0 ? pk : result.fields;
    const where = targetCols
      .map((f) => {
        const v = row[f];
        return v === null || v === undefined
          ? `${quoteIdent(kind, f)} IS NULL`
          : `${quoteIdent(kind, f)} = ${sqlLiteral(kind, v)}`;
      })
      .join(' AND ');
    let sql = '';
    let label = '';
    if (action === 'insert') {
      const cols = result.fields.map((f) => quoteIdent(kind, f)).join(', ');
      const vals = result.fields.map((f) => sqlLiteral(kind, row[f])).join(', ');
      sql = `INSERT INTO ${tableRef(kind, database, table, schema)} (${cols}) VALUES (${vals});`;
      label = 'INSERT 语句';
    } else if (action === 'update') {
      const sets = result.fields
        .map((f) => `${quoteIdent(kind, f)} = ${sqlLiteral(kind, row[f])}`)
        .join(', ');
      sql = `UPDATE ${tableRef(kind, database, table, schema)} SET ${sets} WHERE ${where};`;
      label = 'UPDATE 语句';
    } else if (action === 'where') {
      sql = `WHERE ${where}`;
      label = 'WHERE 条件';
    }
    try {
      await navigator.clipboard.writeText(sql);
      setNotice(`已复制${label}到剪贴板`);
    } catch {
      setError('复制失败：剪贴板不可用');
    }
  };

  /** 复制当前查询 SQL（含筛选与排序状态） */
  const handleCopySql = async () => {
    const sql = `${buildSelectSql(kind, database, table, schema, sort, 0, filter)};`;
    try {
      await navigator.clipboard.writeText(sql);
      setNotice('已复制当前查询 SQL 到剪贴板');
    } catch {
      setError('复制失败：剪贴板不可用');
    }
  };

  return (
    <div className="table-view">
      {/* 功能按钮栏：筛选 + 图标按钮（表名标题已由标签页容器渲染在更上方） */}
      <div className="table-toolbar">
        <input
          className="table-filter"
          value={filterDraft}
          placeholder="筛选：如 name LIKE '%张%'（回车执行）"
          spellCheck={false}
          onChange={(e) => setFilterDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              setFilter(filterDraft.trim());
            } else if (e.key === 'Escape') {
              setFilterDraft('');
              setFilter('');
            }
          }}
        />
        <span className="table-filter-grow" />
        <button
          className="btn-icon"
          title="刷新"
          disabled={refreshing || !ready}
          onClick={() => void handleRefresh()}
        >
          <RefreshIcon size={17} />
        </button>
        <button className="btn-icon" title="新增数据" disabled={!ready} onClick={() => setAddOpen(true)}>
          <PlusIcon size={17} />
        </button>
        <button
          className="btn-icon danger"
          title={
            selectedRows.size > 0 ? `删除选中数据 (${selectedRows.size})` : '删除选中数据'
          }
          disabled={!ready || deleting || selectedRows.size === 0}
          onClick={() => setConfirmDeleteOpen(true)}
        >
          <TrashIcon size={17} />
        </button>
        <button
          className="btn-icon"
          title="复制当前查询 SQL（含筛选/排序）"
          disabled={!ready}
          onClick={() => void handleCopySql()}
        >
          <CopyIcon size={17} />
        </button>
        <button
          className="btn-icon"
          title="查看建表语句 (DDL)"
          disabled={!ready || ddlLoading}
          onClick={() => void handleOpenDdl()}
        >
          <CodeIcon size={17} />
        </button>
        <button
          className="btn-icon"
          title="SQL 查询"
          disabled={!ready}
          onClick={() => setQueryOpen(true)}
        >
          <TerminalIcon size={17} />
        </button>
        <button
          className="btn-icon"
          title={selectedRows.size > 0 ? '生成 API 请求（选中行）' : '生成 API 请求'}
          disabled={!ready || !result}
          onClick={handleToApi}
        >
          <LinkIcon size={17} />
        </button>
        <button
          className="btn-icon"
          title="导出数据"
          disabled={!ready || !result}
          onClick={() => setExportOpen(true)}
        >
          <DownloadIcon size={17} />
        </button>
        <button
          className="btn-icon"
          title={hasMore ? '加载更多' : '已加载全部'}
          disabled={!ready || !hasMore || loadingMore}
          onClick={() => void handleLoadMore()}
        >
          <MoreIcon size={17} />
        </button>
      </div>

      {connecting && <div className="db-error">自动连接 {connection?.name ?? '数据库'}…</div>}
      {notice && <div className="db-error ok">{notice}</div>}
      {error && !connecting && <div className="db-error">{error}</div>}

      {result ? (
        <ResultTable
          result={result}
          selectedRows={selectedRows}
          onToggleRow={ready ? toggleRow : undefined}
          fieldsInfo={fieldsInfo}
          onCellEdit={ready ? handleCellEdit : undefined}
          sort={sort}
          onSort={ready ? handleSort : undefined}
          onRowAction={ready ? handleRowAction : undefined}
          widthKey={`${connectionId}|${database}|${schema}|${table}`}
        />
      ) : (
        !error &&
        !connecting && (
          <div className="table-skeleton" aria-label="加载中">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="table-skeleton-row" style={{ width: `${92 - i * 6}%` }} />
            ))}
          </div>
        )
      )}

      {confirmDeleteOpen && (
        <Modal open title="确认删除" width={420} onClose={() => setConfirmDeleteOpen(false)}>
          <p className="modal-confirm-text">
            确定删除选中的 <b>{selectedRows.size}</b> 行数据吗？
            <br />
            该操作将执行 <code>DELETE</code> 语句且不可撤销。
          </p>
          <div className="modal-actions">
            <button className="btn-cancel" onClick={() => setConfirmDeleteOpen(false)}>
              取消
            </button>
            <button
              className="btn-danger-text"
              disabled={deleting}
              onClick={() => {
                setConfirmDeleteOpen(false);
                void handleDelete();
              }}
            >
              {deleting ? '删除中…' : '确认删除'}
            </button>
          </div>
        </Modal>
      )}

      {addOpen && result && (
        <AddRowModal
          connectionId={connectionId}
          database={database}
          schema={schema}
          table={table}
          kind={kind}
          fields={result.fields}
          onClose={() => setAddOpen(false)}
          onCreated={() => void handleRefresh()}
        />
      )}

      {queryOpen && (
        <QueryModal
          connectionId={connectionId}
          database={database}
          schema={schema}
          table={table}
          kind={kind}
          onClose={() => setQueryOpen(false)}
        />
      )}

      {exportOpen && result && (
        <ExportModal
          result={result}
          database={database}
          schema={schema}
          table={table}
          kind={kind}
          onClose={() => setExportOpen(false)}
        />
      )}

      {ddlOpen && (
        <DdlModal
          table={table}
          sql={ddl?.sql ?? ''}
          error={ddl?.error}
          onClose={() => setDdlOpen(false)}
        />
      )}
    </div>
  );
}
