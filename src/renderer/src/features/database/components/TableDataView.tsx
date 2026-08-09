import { useCallback, useEffect, useRef, useState } from 'react';
import type { DbFieldInfo, DbKind, DbQueryResult } from '@shared/types';
import { ResultTable, type RowAction } from './ResultTable';
import { DdlModal } from './DdlModal';
import { ExportModal } from './ExportModal';
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSep } from '@/components/ui/Toolbar';

import {
  CheckIcon,
  CloseIcon,
  CodeIcon,
  CopyIcon,
  DownloadIcon,
  LinkIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon
} from '@/components/icons';
import {
  buildDeleteSql,
  buildWhereClause,
  cellText,
  extractTableRefs,
  quoteIdent,
  sqlLiteral,
  sqlLiteralFor,
  tableRef
} from './sql';
import { createAndOpenApiRequest } from '@/features/api-client';
import { TABLE_COMMENT_EVENT } from '@/features/types';
import { loadConnection, setCurrentConnectionId } from '../store';
interface Props {
  connectionId: string;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
}

const PAGE_SIZE = 200;
/** 分页查询每页行数（多查 1 行用于探测是否还有更多，展示时截断回 PAGE_SIZE） */
const PAGE_QUERY_LIMIT = PAGE_SIZE + 1;

/** 根据数据库类型拼接查询 SQL（支持排序、筛选与分页）；orderByRaw 为文本 ORDER BY（优先于表头 sort） */
function buildSelectSql(
  kind: DbKind,
  database: string,
  table: string,
  schema: string,
  sort: { col: string; dir: 'ASC' | 'DESC' } | null,
  offset: number,
  where = '',
  orderByRaw = '',
  limit = PAGE_SIZE
): string {
  const parts = [`SELECT * FROM ${tableRef(kind, database, table, schema)}`];
  const w = where.trim();
  if (w) {
    parts.push(`WHERE ${w}`);
  }
  const order = orderByRaw.trim() || (sort ? `${quoteIdent(kind, sort.col)} ${sort.dir}` : '');
  if (order) {
    parts.push(`ORDER BY ${order}`);
  }
  if (kind === 'mssql') {
    // SQL Server 无 LIMIT/OFFSET：OFFSET-FETCH 必须带 ORDER BY（无排序时用 (SELECT NULL)）
    if (!order) parts.push(`ORDER BY (SELECT NULL)`);
    parts.push(`OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);
  } else {
    parts.push(`LIMIT ${limit} OFFSET ${offset}`);
  }
  return parts.join(' ');
}

/**
 * 行内容指纹：提交时校验目标行是否仍是记录待提交变更时的行。
 * 排序/刷新/筛选或他人并发修改会重建 result、使行号索引错位；
 * 指纹不一致则拒绝提交该行并提示刷新，杜绝静默错写其他行。
 */
function rowFingerprint(row: Record<string, unknown>): string {
  return Object.keys(row)
    .sort()
    .map((k) => `${k}=${JSON.stringify(row[k] ?? null)}`)
    .join('\u0000');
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
  // 驱动未安装：自动连接失败且错误为「驱动未安装」时置位，错误区给出「下载驱动」操作
  const [driverMissing, setDriverMissing] = useState(false);
  const [downloadingDriver, setDownloadingDriver] = useState(false);
  // 驱动下载成功后递增，重新触发自动连接
  const [retryTick, setRetryTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  // 行内新增模式：表格末尾出现可编辑新行（DataGrip 风格，字段多靠横向滚动）
  const [insertMode, setInsertMode] = useState(false);
  const [insertValues, setInsertValues] = useState<Record<string, string>>({});
  // DataGrip 式待提交缓冲：单元格更新 / 删除标记，点「提交」才写入数据库；
  // 每条记录携带记录时的行指纹（fp），提交时校验行未变化（排序/刷新/他人修改后防错行写入）
  const [pendingUpdates, setPendingUpdates] = useState<
    Record<string, { value: string; fp: string }>
  >({});
  const [pendingDeletes, setPendingDeletes] = useState<Map<number, string>>(new Map());
  const [committing, setCommitting] = useState(false);
  // 表字段元数据（名称 → 类型/注释），用于表头悬停提示与列名补全
  const [fieldsInfo, setFieldsInfo] = useState<Record<string, DbFieldInfo>>({});
  // 分页与排序状态
  const [offset, setOffset] = useState(0);
  // 查询代际号：加载更多 / 刷新 / 参数变化共用，最新一代胜出（防飞行中分页拼接错位）
  const loadGenRef = useRef(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sort, setSort] = useState<{ col: string; dir: 'ASC' | 'DESC' } | null>(null);
  // DataGrip 两段式筛选：WHERE 条件与 ORDER BY 排序（回车提交后生效，驱动主查询）
  const [filter, setFilter] = useState('');
  const [whereDraft, setWhereDraft] = useState('');
  const [sqlOrderBy, setSqlOrderBy] = useState('');
  const [orderByDraft, setOrderByDraft] = useState('');
  // DDL 弹窗状态（点击按钮时拉取建表语句）
  const [ddlOpen, setDdlOpen] = useState(false);
  const [ddl, setDdl] = useState<{ sql: string; error?: string } | null>(null);
  const [ddlLoading, setDdlLoading] = useState(false);
  // 导出弹窗
  const [exportOpen, setExportOpen] = useState(false);
  // 筛选校验错误提示（DataGrip 筛选条下方展示）
  const [sqlError, setSqlError] = useState<string | null>(null);
  // 复制反馈提示（短暂显示后自动消失）
  const [notice, setNotice] = useState<string | null>(null);
  // 初始是否已连接：查询主进程真实连接状态（避免切换标签时误判未连接而重复自动连接）
  const [ready, setReady] = useState(false);

  const connection = loadConnection(connectionId);
  const kind = connection?.kind ?? 'mysql';

  const query = useCallback(
    async (sql: string) => {
      return window.yolen.queryDb(connectionId, sql);
    },
    [connectionId]
  );

  // 确保连接：已建立则直接就绪；未建立才自动连接（连接成功后置 ready 触发查询）
  useEffect(() => {
    let cancelled = false;

    const autoConnect = () => {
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
            setDriverMissing(false);
            setReady(true);
          } else {
            setError(res.error ?? '自动连接失败，请在面板中手动连接');
            // 驱动未安装：错误区给出「下载驱动」入口（下载成功后自动重连）
            if (res.error?.includes('驱动未安装')) {
              setDriverMissing(true);
            }
          }
        })
        .catch((e) => {
          if (!cancelled) setError(String(e));
        })
        .finally(() => {
          if (!cancelled) setConnecting(false);
        });
    };

    window.yolen
      .isDbConnected(connectionId)
      .then((connected) => {
        if (cancelled) return;
        if (connected) {
          setReady(true);
        } else {
          autoConnect();
        }
      })
      .catch(() => {
        if (!cancelled) autoConnect();
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, retryTick]);

  // 查询表数据（连接就绪后；排序/筛选变化时重置到第一页）
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    // 新代际：使飞行中的「加载更多」结果作废，避免拼接错位
    loadGenRef.current += 1;
    // 多查 1 行探测是否还有更多（hasMore = 返回行数 > PAGE_SIZE，避免恰好满页时多一次加载）
    query(buildSelectSql(kind, database, table, schema, sort, 0, filter, sqlOrderBy, PAGE_QUERY_LIMIT))
      .then((res) => {
        if (cancelled) return;
        const rows = res.rows.slice(0, PAGE_SIZE);
        setResult({ ...res, rows, rowCount: rows.length });
        setError(res.ok ? null : (res.error ?? '查询失败'));
        setHasMore(res.ok && res.rows.length > PAGE_SIZE);
        setOffset(0);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [ready, connectionId, kind, database, table, schema, sort, filter, sqlOrderBy, query]);

  /** 下载当前连接类型的驱动（驱动未安装时错误区显示入口；成功后自动重连） */
  const handleDownloadDriver = async () => {
    const config = loadConnection(connectionId);
    if (!config || downloadingDriver) return;
    setDownloadingDriver(true);
    setError(null);
    try {
      const res = await window.yolen.ensureDbDriver(config.kind);
      if (res.ok) {
        setDriverMissing(false);
        // 递增重连 tick，重新触发自动连接
        setRetryTick((t) => t + 1);
      } else {
        setError(res.error ?? '驱动下载失败');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setDownloadingDriver(false);
    }
  };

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
  }, [ready, connectionId, database, table, schema]);

  // 拉取表注释 → 通知顶部标签栏展示（连接就绪后才拉取，避免连接未建立时失败）
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    window.yolen
      .getDbTableComment(connectionId, database, table, schema)
      .then((res) => {
        if (cancelled || !res.ok) return;
        const comment = res.comment.trim();
        if (!comment) return;
        const tabId = `table|${connectionId}|${database}|${schema}|${table}`;
        window.dispatchEvent(new CustomEvent(TABLE_COMMENT_EVENT, { detail: { tabId, comment } }));
      })
      .catch(() => {
        // 忽略：无注释或查询失败不影响数据展示
      });
    return () => {
      cancelled = true;
    };
  }, [ready, connectionId, database, table, schema]);

  // 复制反馈自动消失
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 2000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    // 新代际：作废飞行中的「加载更多」
    loadGenRef.current += 1;
    try {
      const res = await query(
        buildSelectSql(kind, database, table, schema, sort, 0, filter, sqlOrderBy, PAGE_QUERY_LIMIT)
      );
      const rows = res.rows.slice(0, PAGE_SIZE);
      setResult({ ...res, rows, rowCount: rows.length });
      setError(res.ok ? null : (res.error ?? '查询失败'));
      setHasMore(res.ok && res.rows.length > PAGE_SIZE);
      setOffset(0);
      setSelectedRows(new Set());
    } finally {
      setRefreshing(false);
    }
  }, [query, kind, database, table, schema, sort, filter, sqlOrderBy]);

  // 新增行输入值 ref：提交时读取最新值，输入过程不重建回调
  const insertValuesRef = useRef(insertValues);
  useEffect(() => {
    insertValuesRef.current = insertValues;
  }, [insertValues]);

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

  /** 待提交变更总数（新增行 1 + 更新单元格 + 删除行） */
  const pendingCount =
    (insertMode ? 1 : 0) + Object.keys(pendingUpdates).length + pendingDeletes.size;

  /**
   * 提交所有待提交更改（DataGrip：统一生效）。执行顺序：更新 → 新增 → 删除；
   * 任一失败继续执行其余，最后汇总错误；无论成败都清空缓冲并刷新（已执行项已生效，
   * 失败项需重新操作，避免重试重复执行）。
   */
  const handleCommit = useCallback(async () => {
    if (!result) return;
    setCommitting(true);
    setError(null);
    const errors: string[] = [];
    try {
      // 1. 单元格更新：UPDATE ... SET col = 新值 WHERE 主键/整行
      for (const [key, pending] of Object.entries(pendingUpdates)) {
        const sep = key.indexOf(':');
        const i = Number(key.slice(0, sep));
        const field = key.slice(sep + 1);
        const row = result.rows[i];
        if (!row) continue;
        // 行指纹校验：排序/刷新/并发修改后行号索引已错位，拒绝提交防静默错写其他行
        if (rowFingerprint(row) !== pending.fp) {
          errors.push(
            `更新第 ${i + 1} 行「${field}」：行数据已变化（排序/刷新或他人修改），请刷新后重试`
          );
          continue;
        }
        const pk = primaryCols();
        const where = buildWhereClause(kind, pk ?? result.fields, row);
        // 值按列类型序列化（pg 的 bytea/数组列按 PG 语义写回，其余与通用一致）
        const sql = `UPDATE ${tableRef(kind, database, table, schema)} SET ${quoteIdent(kind, field)} = ${sqlLiteralFor(kind, pending.value, fieldsInfo?.[field]?.type)} WHERE ${where}`;
        const res = await query(sql);
        if (!res.ok) {
          errors.push(`更新第 ${i + 1} 行「${field}」：${res.error ?? '失败'}`);
        } else if (res.rowCount === 0) {
          // 0 行受影响：主键为 BIGINT（JS number 精度丢失）或行已被他人修改/删除——绝不静默，提示刷新重试
          errors.push(
            `更新第 ${i + 1} 行「${field}」：0 行受影响（数据可能已变更，或主键为 BIGINT 超出精度，请刷新后重试）`
          );
        }
      }
      // 2. 新增（编辑行）：INSERT 只提交填了值的列，自增列自动生成
      if (insertMode) {
        const values = insertValuesRef.current;
        const cols = result.fields.filter(
          (f) => fieldsInfo?.[f]?.isAutoIncrement !== true && (values[f] ?? '').trim() !== ''
        );
        if (cols.length === 0) {
          errors.push('新增：请至少填写一个字段值');
        } else {
          const colList = cols.map((f) => quoteIdent(kind, f)).join(', ');
          const valList = cols
            .map((f) => sqlLiteralFor(kind, values[f].trim(), fieldsInfo?.[f]?.type))
            .join(', ');
          const sql = `INSERT INTO ${tableRef(kind, database, table, schema)} (${colList}) VALUES (${valList})`;
          const res = await query(sql);
          if (!res.ok) errors.push(`新增：${res.error ?? '失败'}`);
        }
      }
      // 3. 删除：优先按主键列定位（无主键回退整行等值）；行指纹校验防排序/刷新后误删其他行
      for (const [idx, fp] of pendingDeletes) {
        const row = result.rows[idx];
        if (!row) continue;
        if (rowFingerprint(row) !== fp) {
          errors.push(`删除第 ${idx + 1} 行：行数据已变化（排序/刷新或他人修改），请刷新后重试`);
          continue;
        }
        const sql = buildDeleteSql(
          kind,
          database,
          table,
          result.fields,
          row,
          primaryCols(),
          schema
        );
        const res = await query(sql);
        if (!res.ok) {
          errors.push(`删除第 ${idx + 1} 行：${res.error ?? '失败'}`);
        } else if (res.rowCount === 0) {
          // 0 行受影响：数据已被人删除/修改（或主键为 BIGINT 精度丢失）——提示而非静默「成功」
          errors.push(`删除第 ${idx + 1} 行：0 行受影响（数据可能已变更，请刷新后重试）`);
        }
      }
    } catch (e) {
      errors.push(String(e));
    } finally {
      setCommitting(false);
    }
    setPendingUpdates({});
    setPendingDeletes(new Map());
    setInsertMode(false);
    setInsertValues({});
    if (errors.length > 0) {
      setError(`部分操作未生效：\n${errors.join('\n')}`);
    }
    await handleRefresh();
  }, [
    result,
    insertMode,
    pendingUpdates,
    pendingDeletes,
    primaryCols,
    query,
    kind,
    database,
    table,
    schema,
    fieldsInfo,
    handleRefresh
  ]);

  /** 回滚所有待提交更改（不写入数据库） */
  const handleRollback = useCallback(() => {
    setPendingUpdates({});
    setPendingDeletes(new Map());
    setInsertMode(false);
    setInsertValues({});
    setError(null);
  }, []);

  const handleInsertChange = useCallback((f: string, v: string) => {
    setInsertValues((prev) => ({ ...prev, [f]: v }));
  }, []);

  const handleInsertCancel = useCallback(() => {
    setInsertMode(false);
    setInsertValues({});
    setError(null);
  }, []);

  /** 加载更多：追加下一页数据（多查 1 行探测；加载期间参数变化则丢弃旧结果防错位） */
  const handleLoadMore = async () => {
    if (loadingMore) return;
    const gen = loadGenRef.current;
    setLoadingMore(true);
    try {
      const next = offset + PAGE_SIZE;
      const res = await query(
        buildSelectSql(kind, database, table, schema, sort, next, filter, sqlOrderBy, PAGE_QUERY_LIMIT)
      );
      // 飞行中用户刷新/换排序/换筛选：新代际已开始，丢弃本次分页结果
      if (gen !== loadGenRef.current) return;
      if (res.ok) {
        const rows = res.rows.slice(0, PAGE_SIZE);
        setResult((prev) =>
          prev
            ? { ...res, rows: [...prev.rows, ...rows], rowCount: prev.rowCount + rows.length }
            : { ...res, rows, rowCount: rows.length }
        );
        setHasMore(res.rows.length > PAGE_SIZE);
        setOffset(next);
      } else {
        setError(res.error ?? '加载更多失败');
      }
    } catch (e) {
      if (gen === loadGenRef.current) setError(String(e));
    } finally {
      setLoadingMore(false);
    }
  };

  /** 点击表头排序：无排序 → ASC → DESC → 取消；同时清空文本 ORDER BY（表头排序优先） */
  const handleSort = useCallback((col: string) => {
    setSqlOrderBy('');
    setSort((prev) => {
      if (!prev || prev.col !== col) return { col, dir: 'ASC' };
      if (prev.dir === 'ASC') return { col, dir: 'DESC' };
      return null;
    });
  }, []);

  /** 行选中：普通点击单选；Ctrl/⌘+点击 追加/移除（多选） */
  const toggleRow = useCallback((index: number, additive = false) => {
    setSelectedRows((prev) => {
      if (!additive) return new Set([index]);
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }, []);

  /** 单元格编辑：记录为待提交更新（黄色标记，点「提交」后统一执行 UPDATE） */
  const handleCellEdit = useCallback(
    (rowIndex: number, field: string, value: string) => {
      if (!result) return;
      const row = result.rows[rowIndex];
      if (!row) return;
      const key = `${rowIndex}:${field}`;
      // 改回与当前显示值一致 → 撤销该单元格的待提交更新
      if (cellText(row[field]) === value) {
        setPendingUpdates((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        return;
      }
      setPendingUpdates((prev) => ({ ...prev, [key]: { value, fp: rowFingerprint(row) } }));
    },
    [result]
  );

  /** 标记/取消标记选中行为待删除（红色标记，点「提交」后统一执行 DELETE） */
  const handleToggleDelete = useCallback(() => {
    if (!result || selectedRows.size === 0) return;
    setPendingDeletes((prev) => {
      const next = new Map(prev);
      for (const idx of selectedRows) {
        if (next.has(idx)) {
          next.delete(idx);
        } else {
          // 记录行指纹：提交时校验行未变化（排序/刷新后行号错位防误删其他行）
          next.set(idx, rowFingerprint(result.rows[idx] ?? {}));
        }
      }
      return next;
    });
    setSelectedRows(new Set());
    setError(null);
  }, [result, selectedRows]);

  /** 查看建表语句（DDL） */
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

  /** 跨模块联动：将当前表（或主键定位的单行）生成 GET 请求，交给 API 客户端 */
  const buildApiRequest = (row: Record<string, unknown> | undefined) => {
    const pk = primaryCols();
    // 从连接配置取 host/port（不再硬编码 localhost:3000）
    const conn = loadConnection(connectionId);
    const host = conn?.host || 'localhost';
    const port = conn?.port ? `:${conn.port}` : '';
    let url = `http://${host}${port}/api/${table}`;
    let name = `GET ${table}`;
    if (pk && row) {
      const pkPath = pk.map((c) => encodeURIComponent(cellText(row[c]))).join('/');
      url = `${url}/${pkPath}`;
      name = `GET ${table}/${pkPath}`;
    }
    // 经 api-client 公共入口创建并打开请求（不直接 import 内部 store）
    createAndOpenApiRequest({ name, method: 'GET', url });
  };

  /** 生成 API 请求（跨模块联动）：选中单行且表有主键时按主键定位，否则请求整表 */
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
    const where = buildWhereClause(kind, targetCols, row);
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
    const sql = `${buildSelectSql(kind, database, table, schema, sort, 0, filter, sqlOrderBy)};`;
    try {
      await navigator.clipboard.writeText(sql);
      setNotice('已复制当前查询 SQL 到剪贴板');
    } catch {
      setError('复制失败：剪贴板不可用');
    }
  };

  /** 校验生成的查询仅引用当前表（子查询跨表也会被拦截） */
  const ensureOnlyCurrentTable = (sql: string): string | null => {
    const currentTableLower = table.toLowerCase();
    const forbidden: string[] = [];
    for (const hit of extractTableRefs(sql)) {
      const bare = (hit.normalized.split('.').pop() ?? '').toLowerCase();
      if (bare !== currentTableLower && !forbidden.includes(hit.raw)) forbidden.push(hit.raw);
    }
    if (forbidden.length === 0) return null;
    return (
      `仅支持查询当前表「${table}」的数据（检测到其他表引用：${forbidden.join('、')}）。` +
      '如需查询其他表，请先双击左侧对应表打开，再输入查询条件。'
    );
  };

  /** 提交 WHERE 条件（回车）：校验通过后生效并刷新主查询 */
  const submitWhere = () => {
    // 兼容旧版快捷写法：`where id = 1` 自动剥离 where 前缀
    const w = whereDraft.trim().replace(/^where\s+/i, '');
    if (!w) {
      setFilter('');
      setSqlError(null);
      return;
    }
    const err = ensureOnlyCurrentTable(
      `SELECT * FROM ${tableRef(kind, database, table, schema)} WHERE ${w}`
    );
    if (err) {
      setSqlError(err);
      return;
    }
    setSqlError(null);
    setFilter(w);
  };

  /** 提交 ORDER BY（回车）：校验通过后生效（文本排序优先于表头排序） */
  const submitOrderBy = () => {
    // 兼容旧版快捷写法：`order by id desc` 自动剥离 order by 前缀
    const o = orderByDraft.trim().replace(/^order\s+by\s+/i, '');
    if (!o) {
      setSqlOrderBy('');
      setSqlError(null);
      return;
    }
    const err = ensureOnlyCurrentTable(
      `SELECT * FROM ${tableRef(kind, database, table, schema)}${
        filter ? ` WHERE ${filter}` : ''
      } ORDER BY ${o}`
    );
    if (err) {
      setSqlError(err);
      return;
    }
    setSqlError(null);
    setSqlOrderBy(o);
    setSort(null);
  };

  return (
    <div className="table-view">
      {/* 功能按钮栏：透明工具条，图标按钮，分组分隔（Toolbar 组件统一尺寸） */}
      <Toolbar>
        <ToolbarGroup>
          <ToolbarButton
            icon={RefreshIcon}
            title="刷新数据"
            disabled={refreshing || !ready}
            onClick={() => void handleRefresh()}
          />
          <ToolbarButton
            icon={PlusIcon}
            title="新增数据（提交后生效）"
            disabled={!ready}
            onClick={() => {
              setError(null);
              setInsertValues({});
              setInsertMode(true);
            }}
          />
          <ToolbarButton
            icon={TrashIcon}
            variant="danger"
            title="标记删除选中行（提交后生效）"
            disabled={!ready || committing || selectedRows.size === 0}
            onClick={handleToggleDelete}
          />
        </ToolbarGroup>
        <ToolbarSep />
        <ToolbarGroup>
          <ToolbarButton
            icon={CheckIcon}
            variant="accent"
            title="提交所有更改（写入数据库）"
            disabled={pendingCount === 0 || committing}
            badge={pendingCount > 0 ? pendingCount : undefined}
            onClick={() => void handleCommit()}
          />
          <ToolbarButton
            icon={CloseIcon}
            title="回滚所有待提交更改"
            disabled={pendingCount === 0}
            onClick={handleRollback}
          />
        </ToolbarGroup>
        <ToolbarSep />
        <ToolbarGroup>
          <ToolbarButton
            icon={CodeIcon}
            title="查看建表语句 (DDL)"
            disabled={!ready || ddlLoading}
            onClick={() => void handleOpenDdl()}
          />
          <ToolbarButton
            icon={DownloadIcon}
            title="导出数据"
            disabled={!ready || !result}
            onClick={() => setExportOpen(true)}
          />
          <ToolbarButton
            icon={CopyIcon}
            title="复制当前查询 SQL（含筛选/排序）"
            disabled={!ready}
            onClick={() => void handleCopySql()}
          />
        </ToolbarGroup>
        <ToolbarSep />
        <ToolbarGroup>
          <ToolbarButton
            icon={LinkIcon}
            variant="accent"
            title="生成 API 请求（跨模块联动）"
            disabled={!ready || !result}
            onClick={handleToApi}
          />
        </ToolbarGroup>
      </Toolbar>

      {/* DataGrip 两段式筛选：WHERE + ORDER BY（回车提交生效，仅限查询当前表数据） */}
      <div className="sql-filter-bar">
        <div className="sql-filter-seg">
          <span className="sql-filter-keyword">WHERE</span>
          <input
            className="table-filter"
            list="sql-where-cols"
            value={whereDraft}
            placeholder="条件，如 id = 1 或 name LIKE '%张%'（回车生效）"
            spellCheck={false}
            onChange={(e) => setWhereDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitWhere();
              else if (e.key === 'Escape') {
                setWhereDraft('');
                setFilter('');
                setSqlError(null);
              }
            }}
          />
        </div>
        <div className="sql-filter-seg">
          <span className="sql-filter-keyword">ORDER BY</span>
          <input
            className="table-filter"
            list="sql-order-cols"
            value={orderByDraft}
            placeholder="如 id DESC, created_at（回车生效）"
            spellCheck={false}
            onChange={(e) => setOrderByDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitOrderBy();
              else if (e.key === 'Escape') {
                setOrderByDraft('');
                setSqlOrderBy('');
                setSqlError(null);
              }
            }}
          />
        </div>
        {/* 列名补全（基于当前表字段，DataGrip 风格轻提示） */}
        <datalist id="sql-where-cols">
          {Object.keys(fieldsInfo).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        <datalist id="sql-order-cols">
          {Object.keys(fieldsInfo).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </div>

      {/* 生效中的筛选/排序摘要（可单独清除） */}
      {(filter || sqlOrderBy) && (
        <div className="sql-filter-active">
          {filter && (
            <span className="sql-filter-active-chip">
              WHERE {filter}
              <button
                className="sql-filter-clear"
                title="清除 WHERE 条件"
                onClick={() => {
                  setFilter('');
                  setWhereDraft('');
                  setSqlError(null);
                }}
              >
                ×
              </button>
            </span>
          )}
          {sqlOrderBy && (
            <span className="sql-filter-active-chip">
              ORDER BY {sqlOrderBy}
              <button
                className="sql-filter-clear"
                title="清除排序"
                onClick={() => {
                  setSqlOrderBy('');
                  setOrderByDraft('');
                  setSqlError(null);
                }}
              >
                ×
              </button>
            </span>
          )}
        </div>
      )}
      {sqlError && <div className="db-error">{sqlError}</div>}

      {connecting && <div className="db-error info">正在连接 {connection?.name ?? '数据库'}…</div>}
      {notice && <div className="db-error ok">{notice}</div>}
      {error && !connecting && (
        <div className="db-error driver-missing">
          {error}
          {driverMissing && (
            <button
              className="btn-save driver-btn"
              disabled={downloadingDriver}
              onClick={() => void handleDownloadDriver()}
            >
              {downloadingDriver ? '下载中…' : '下载驱动'}
            </button>
          )}
        </div>
      )}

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
          insertRow={
            insertMode
              ? {
                  values: insertValues,
                  onChange: handleInsertChange,
                  onCancel: handleInsertCancel,
                  submitting: committing
                }
              : null
          }
          pendingDeleteIndexes={new Set(pendingDeletes.keys())}
          pendingUpdateCells={pendingUpdates}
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

      {/* 加载更多：滚动到底部按需拉取下一页 */}
      {result && hasMore && (
        <div className="table-loadmore">
          <button className="btn-save" disabled={loadingMore} onClick={() => void handleLoadMore()}>
            {loadingMore ? '加载中…' : `加载更多（已显示 ${result.rowCount} 行）`}
          </button>
        </div>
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
