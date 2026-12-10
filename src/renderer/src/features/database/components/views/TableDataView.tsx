import { useCallback, useEffect, useRef, useState } from 'react';
import { dbKindMeta, type DbFieldInfo, type DbQueryResult } from '@shared/types';
import { ResultTable, type RowAction } from '../table/ResultTable';
import { DdlModal } from '../modals/DdlModal';
import { ExportModal } from '../modals/ExportModal';
import { ImportTableModal } from '../modals/ImportTableModal';
import { TableDataViewFilter } from './TableDataViewFilter';
import { TableDataViewToolbar } from './TableDataViewToolbar';
import {
  buildSelectSql,
  buildUpdateSql,
  buildWhereClause,
  cellText,
  quoteIdent,
  sqlLiteral,
  TABLE_PAGE_SIZE,
  tableRef
} from '../sql/sql';
import { useRowEditing } from '../../hooks/useRowEditing';
import { useTableFilter } from '../../hooks/useTableFilter';
import { createAndOpenApiRequest } from '@/features/api-client/index';
import { TABLE_COMMENT_EVENT } from '@/features/types';
import { tableNodeId } from '../../dbTree';
import { ensureConnected, isDbConnectedLocal, loadConnection, subscribeDbState } from '../../store';
import { useQueryCancel } from '../../hooks/useQueryCancel';
import { showToast } from '@/utils/toast';
import { copyText } from '@/utils/clipboard';
import { messageOf } from '@shared/utils';

interface Props {
  connectionId: string;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
}

/** 分页查询每页行数（多查 1 行用于探测是否还有更多，展示时截断回 TABLE_PAGE_SIZE） */
const PAGE_QUERY_LIMIT = TABLE_PAGE_SIZE + 1;

/**
 * 表数据视图：双击表后打开。
 * 若该连接尚未建立，自动连接（无需先回面板点「连接」），连接成功后在右侧展示表数据。
 * 工具栏：刷新 / 新增数据 / 删除选中行。
 * 行内编辑缓冲（useRowEditing）与两段式筛选（useTableFilter）在 hooks/ 中。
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
  // 表字段元数据（名称 → 类型/注释），用于表头悬停提示与列名补全
  const [fieldsInfo, setFieldsInfo] = useState<Record<string, DbFieldInfo>>({});
  // 分页与排序状态
  const [offset, setOffset] = useState(0);
  // 查询代际号：加载更多 / 刷新 / 参数变化共用，最新一代胜出（防飞行中分页拼接错位）
  const loadGenRef = useRef(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sort, setSort] = useState<{ col: string; dir: 'ASC' | 'DESC' } | null>(null);
  // DDL 弹窗状态（点击按钮时拉取建表语句）
  const [ddlOpen, setDdlOpen] = useState(false);
  const [ddl, setDdl] = useState<{ sql: string; error?: string } | null>(null);
  const [ddlLoading, setDdlLoading] = useState(false);
  // 导出弹窗
  const [exportOpen, setExportOpen] = useState(false);
  // 导入弹窗（CSV / Excel → 分批写入）
  const [importOpen, setImportOpen] = useState(false);
  // 复制反馈提示（短暂显示后自动消失）
  const [notice, setNotice] = useState<string | null>(null);
  // 初始是否已连接：查询主进程真实连接状态（避免切换标签时误判未连接而重复自动连接）
  const [ready, setReady] = useState(false);
  // 首屏加载（区别于刷新/加载更多）：三处查询任一进行中都算「运行中」，据此展示中断入口
  const [initialLoading, setInitialLoading] = useState(false);

  const connection = loadConnection(connectionId);
  const kind = connection?.kind ?? 'mysql';
  /** 视图根节点：F5 / 快捷键按可见性判断（保活标签页里隐藏的视图不响应） */
  const rootRef = useRef<HTMLDivElement | null>(null);

  // 查询中断（可中断性由连接类型决定：Redis 无单命令撤销，不展示入口）。
  // SQLite 的取消有副作用：终止 worker 线程后该连接失效需重连（见 useQueryCancel 注释）。
  // owner 用表视图标识：同一连接可能同时跑着 SQL 控制台的查询，取消必须对准本视图发起的那条
  const queryOwner = `table:${connectionId}:${database}:${schema}:${table}`;
  const { canCancel, cancel: cancelQuery } = useQueryCancel(
    connectionId,
    connection?.kind,
    queryOwner
  );
  /** 任一查询进行中：刷新 / 加载更多已有各自状态，此处并入首屏加载 */
  const running = initialLoading || refreshing || loadingMore;

  const query = useCallback(
    async (sql: string) => {
      // database：PostgreSQL 跨库时必须随查询下传（主进程按其另开该库的辅助连接），
      // 其余类型忽略该字段（会话内 USE / 全限定名已覆盖）
      return window.yolen.queryDb(connectionId, sql, undefined, {
        cancelKey: queryOwner,
        ...(database ? { database } : {})
      });
    },
    [connectionId, queryOwner, database]
  );

  // DataGrip 两段式筛选（WHERE/ORDER BY）由 useTableFilter 管理（hooks/useTableFilter.ts）
  const tableFilter = useTableFilter({
    kind,
    database,
    table,
    schema,
    onClearSort: () => setSort(null)
  });

  // 确保连接：已建立则直接就绪；未建立才自动连接（连接成功后置 ready 触发查询）。
  // 先用主进程真实状态判定（本地镜像可能滞后，如 HMR/推送未达），已连接直接就绪，避免重复自动连接
  useEffect(() => {
    let cancelled = false;

    const autoConnect = async () => {
      setConnecting(true);
      try {
        const res = await ensureConnected(connectionId);
        if (cancelled) return;
        if (res.ok) {
          setDriverMissing(false);
          setReady(true);
        } else {
          setError(res.error ?? '自动连接失败，请在面板中手动连接');
          // 驱动未安装：错误区给出「下载驱动」入口（下载成功后自动重连）
          if (res.error?.includes('驱动未安装')) {
            setDriverMissing(true);
          }
        }
      } catch (e) {
        if (!cancelled) setError(messageOf(e));
      } finally {
        if (!cancelled) setConnecting(false);
      }
    };

    window.yolen
      .isDbConnected(connectionId)
      .then((connected) => {
        if (cancelled) return;
        if (connected) {
          setReady(true);
        } else {
          void autoConnect();
        }
      })
      .catch(() => {
        if (!cancelled) void autoConnect();
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, retryTick]);

  // 连接状态感知：本连接重连成功后重新查询（与 DocCollectionView 一致）。
  // 此前没有这条订阅：服务端重启后点「重新连接」，表视图仍显示断连前的旧数据；
  // 首次自动连接失败、修好凭据再连时，视图会永久停在错误页（按钮还都是 disabled）。
  useEffect(() => {
    return subscribeDbState((changedId) => {
      if (changedId === connectionId && isDbConnectedLocal(connectionId)) {
        setRetryTick((t) => t + 1);
      }
    });
  }, [connectionId]);

  // 查询表数据（连接就绪后；排序/筛选变化时重置到第一页）
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    // 新代际：使飞行中的「加载更多」结果作废，避免拼接错位
    loadGenRef.current += 1;
    const loadFirstPage = async () => {
      setInitialLoading(true);
      try {
        // 多查 1 行探测是否还有更多（hasMore = 返回行数 > TABLE_PAGE_SIZE，避免恰好满页时多一次加载）
        const res = await query(
          buildSelectSql(
            kind,
            database,
            table,
            schema,
            sort,
            0,
            tableFilter.filter,
            tableFilter.sqlOrderBy,
            PAGE_QUERY_LIMIT
          )
        );
        if (cancelled) return;
        // 被用户中断：主进程返回的 rows 为空是中断的产物，不能拿它覆盖已有数据
        if (res.cancelled) {
          setError(null);
          // 禁止用「新排序/筛选 + 旧 offset」继续拼接，否则加载更多会错位
          setHasMore(false);
          return;
        }
        const rows = res.rows.slice(0, TABLE_PAGE_SIZE);
        setResult({ ...res, rows, rowCount: rows.length });
        setError(res.ok ? null : (res.error ?? '查询失败'));
        setHasMore(res.ok && res.rows.length > TABLE_PAGE_SIZE);
        setOffset(0);
        // 排序/筛选变化后行集已变：选中索引指向的是新数据行，不清空会高亮错位、
        // 已标记删除的行也会批量误报「行数据已变化」
        setSelectedRows(new Set());
      } catch (e) {
        if (!cancelled) setError(messageOf(e));
      } finally {
        if (!cancelled) setInitialLoading(false);
      }
    };
    // 微任务调度：规避 effect 内同步 setState 级联渲染（set-state-in-effect，与 SqlConsoleView 自动连接同法）
    void Promise.resolve().then(() => {
      if (!cancelled) void loadFirstPage();
    });
    return () => {
      cancelled = true;
    };
  }, [
    ready,
    connectionId,
    kind,
    database,
    table,
    schema,
    sort,
    // 重连成功后 retryTick 递增：ready 可能一直为 true（不变），必须靠它触发重查
    retryTick,
    tableFilter.filter,
    tableFilter.sqlOrderBy,
    query
  ]);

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
      setError(messageOf(e));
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
        // tabId 必须与树节点 id 同一拼装规则（名称段 encodeIdPart 编码）：
        // 手拼原始名时中文 / | / % 表名与 useTableTabs 的 tab.id 对不上，注释静默丢失
        const tabId = tableNodeId(connectionId, database, schema, table);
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
    // 新代际：作废飞行中的「加载更多」；捕获本代——刷新飞行中用户改排序/筛选会启动
    // effect 新查询（代际再 +1），旧刷新的响应不得覆盖新参数下的结果
    const gen = ++loadGenRef.current;
    try {
      const res = await query(
        buildSelectSql(
          kind,
          database,
          table,
          schema,
          sort,
          0,
          tableFilter.filter,
          tableFilter.sqlOrderBy,
          PAGE_QUERY_LIMIT
        )
      );
      if (gen !== loadGenRef.current) return;
      // 被用户中断：保留已有数据，不能用空结果集覆盖（与 loadFirstPage 同一处理）
      if (res.cancelled) {
        setError(null);
        setHasMore(false);
        return;
      }
      const rows = res.rows.slice(0, TABLE_PAGE_SIZE);
      setResult({ ...res, rows, rowCount: rows.length });
      setError(res.ok ? null : (res.error ?? '查询失败'));
      setHasMore(res.ok && res.rows.length > TABLE_PAGE_SIZE);
      setOffset(0);
      setSelectedRows(new Set());
    } finally {
      // 同 gen 守卫：新查询已接管进行中状态时，旧刷新收尾不得清掉它
      if (gen === loadGenRef.current) setRefreshing(false);
    }
  }, [query, kind, database, table, schema, sort, tableFilter.filter, tableFilter.sqlOrderBy]);

  /** 中断当前查询：数据保持中断前的状态，不视为失败 */
  const handleCancel = async () => {
    const res = await cancelQuery();
    if (res.ok) showToast('已中断查询');
    else showToast(res.error ?? '取消失败', 'error');
  };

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

  // 行内新增模式与待提交缓冲等行编辑状态由 useRowEditing 管理（hooks/useRowEditing.ts）
  const editing = useRowEditing({
    result,
    kind,
    database,
    table,
    schema,
    fieldsInfo,
    primaryCols,
    query,
    onRefresh: handleRefresh,
    onError: setError
  });

  /**
   * 刷新守卫：存在待提交改动时拒绝刷新。
   * 待提交的更新/删除按「结果集里的行号」记账，重新查询后行号可能指向别的行——
   * 直接刷新会让它们落到错行（F5 让这个误操作变得极易触发），故先要求提交或撤销。
   */
  const refreshGuarded = useCallback(() => {
    if (editing.pendingCount > 0) {
      showToast(`有 ${editing.pendingCount} 处未提交改动，请先提交或撤销后再刷新`, 'error');
      return;
    }
    void handleRefresh();
  }, [editing.pendingCount, handleRefresh]);

  /**
   * F5 刷新（Navicat / DBeaver / DataGrip 一致的习惯键）：只重查本视图，不整窗重载。
   * 标签页保活时隐藏的视图也会收到 window 事件，故按可见性过滤。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F5' || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if ((rootRef.current?.getClientRects().length ?? 0) === 0) return;
      e.preventDefault();
      refreshGuarded();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [refreshGuarded]);

  /**
   * 删除选中行：只标记「待删除」（不直接落库），由工具栏「提交」统一执行。
   * 工具栏按钮与表格 Delete 键共用同一入口，避免两条路径日后各改一半。
   */
  const markSelectedRowsDeleted = useCallback(() => {
    editing.handleToggleDelete(selectedRows);
    setSelectedRows(new Set());
    setError(null);
  }, [editing, selectedRows]);

  /** 加载更多：追加下一页数据（多查 1 行探测；加载期间参数变化则丢弃旧结果防错位） */
  const handleLoadMore = async () => {
    if (loadingMore) return;
    const gen = loadGenRef.current;
    setLoadingMore(true);
    try {
      const next = offset + TABLE_PAGE_SIZE;
      const res = await query(
        buildSelectSql(
          kind,
          database,
          table,
          schema,
          sort,
          next,
          tableFilter.filter,
          tableFilter.sqlOrderBy,
          PAGE_QUERY_LIMIT
        )
      );
      // 飞行中用户刷新/换排序/换筛选：新代际已开始，丢弃本次分页结果
      if (gen !== loadGenRef.current) return;
      if (res.ok) {
        const rows = res.rows.slice(0, TABLE_PAGE_SIZE);
        setResult((prev) =>
          prev
            ? { ...res, rows: [...prev.rows, ...rows], rowCount: prev.rowCount + rows.length }
            : { ...res, rows, rowCount: rows.length }
        );
        setHasMore(res.rows.length > TABLE_PAGE_SIZE);
        setOffset(next);
      } else if (!res.cancelled) {
        // 被用户中断不算失败：保留已加载的数据，不弹错误
        setError(res.error ?? '加载更多失败');
      }
    } catch (e) {
      if (gen === loadGenRef.current) setError(messageOf(e));
    } finally {
      setLoadingMore(false);
    }
  };

  /** 点击表头排序：无排序 → ASC → DESC → 取消；同时清空文本 ORDER BY（表头排序优先） */
  const handleSort = useCallback(
    (col: string) => {
      tableFilter.setSqlOrderBy('');
      setSort((prev) => {
        if (!prev || prev.col !== col) return { col, dir: 'ASC' };
        if (prev.dir === 'ASC') return { col, dir: 'DESC' };
        return null;
      });
    },
    [tableFilter]
  );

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

  /** 查看建表语句（DDL） */
  const handleOpenDdl = async () => {
    setDdlOpen(true);
    setDdlLoading(true);
    setDdl(null);
    try {
      const res = await window.yolen.getDbDdl(connectionId, database, table, schema);
      setDdl({ sql: res.sql, error: res.error });
    } catch (e) {
      setDdl({ sql: '', error: messageOf(e) });
    } finally {
      setDdlLoading(false);
    }
  };

  /** 跨模块联动：将当前表（或主键定位的单行）生成 GET 请求，交给 API 客户端 */
  const buildApiRequest = (row: Record<string, unknown> | undefined) => {
    // 文件型数据库（SQLite）无 host/port，无法生成有效的 HTTP 请求地址，禁用该联动
    if (dbKindMeta(kind).fileBased) return;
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
      const assignments = result.fields.map(
        (f) => `${quoteIdent(kind, f)} = ${sqlLiteral(kind, row[f])}`
      );
      // ClickHouse 无 UPDATE 语句：复制 ALTER TABLE … UPDATE mutation（与提交路径同一生成函数）
      sql = `${buildUpdateSql(kind, database, table, schema, assignments, where)};`;
      label = kind === 'clickhouse' ? 'ALTER UPDATE 语句' : 'UPDATE 语句';
    } else if (action === 'where') {
      sql = `WHERE ${where}`;
      label = 'WHERE 条件';
    }
    if (await copyText(sql)) setNotice(`已复制${label}到剪贴板`);
    else setError('复制失败：剪贴板不可用');
  };

  /** 复制当前查询 SQL（含筛选与排序状态） */
  const handleCopySql = async () => {
    const sql = `${buildSelectSql(
      kind,
      database,
      table,
      schema,
      sort,
      0,
      tableFilter.filter,
      tableFilter.sqlOrderBy
    )};`;
    if (await copyText(sql)) setNotice('已复制当前查询 SQL 到剪贴板');
    else setError('复制失败：剪贴板不可用');
  };

  return (
    <div className="table-view" ref={rootRef}>
      {/* 功能按钮栏：透明工具条，图标按钮，分组分隔（Toolbar 组件统一尺寸） */}
      <TableDataViewToolbar
        refreshing={refreshing}
        running={running}
        canCancel={canCancel}
        ready={ready}
        committing={editing.committing}
        pendingCount={editing.pendingCount}
        hasSelection={selectedRows.size > 0}
        ddlLoading={ddlLoading}
        hasResult={result !== null}
        onRefresh={refreshGuarded}
        onCancel={() => void handleCancel()}
        onInsert={() => {
          setError(null);
          editing.beginInsert();
        }}
        onToggleDelete={markSelectedRowsDeleted}
        onCommit={() => void editing.handleCommit()}
        onRollback={editing.handleRollback}
        onOpenDdl={() => void handleOpenDdl()}
        onExport={() => setExportOpen(true)}
        onImport={() => setImportOpen(true)}
        onCopySql={() => void handleCopySql()}
        onToApi={handleToApi}
        canApi={!dbKindMeta(kind).fileBased}
      />

      {/* DataGrip 两段式筛选：WHERE + ORDER BY（回车提交生效，仅限查询当前表数据） */}
      <TableDataViewFilter
        whereDraft={tableFilter.whereDraft}
        orderByDraft={tableFilter.orderByDraft}
        filter={tableFilter.filter}
        sqlOrderBy={tableFilter.sqlOrderBy}
        sqlError={tableFilter.sqlError}
        fieldsInfo={fieldsInfo}
        onWhereChange={tableFilter.setWhereDraft}
        onOrderByChange={tableFilter.setOrderByDraft}
        onSubmitWhere={tableFilter.submitWhere}
        onSubmitOrderBy={tableFilter.submitOrderBy}
        onWhereEscape={tableFilter.clearWhere}
        onOrderByEscape={tableFilter.clearOrderBy}
        onClearWhere={tableFilter.clearWhere}
        onClearOrderBy={tableFilter.clearOrderBy}
      />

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
          onCellEdit={ready ? editing.handleCellEdit : undefined}
          sort={sort}
          onSort={ready ? handleSort : undefined}
          onRowAction={ready ? handleRowAction : undefined}
          widthKey={`${connectionId}|${database}|${schema}|${table}`}
          insertRow={
            editing.insertMode
              ? {
                  values: editing.insertValues,
                  onChange: editing.handleInsertChange,
                  onCancel: editing.handleInsertCancel,
                  submitting: editing.committing
                }
              : null
          }
          pendingDeleteIndexes={new Set(editing.pendingDeletes.keys())}
          pendingUpdateCells={editing.pendingUpdates}
          onDeleteSelectedRows={markSelectedRowsDeleted}
        />
      ) : (
        !error &&
        !connecting &&
        (initialLoading || refreshing ? (
          <div className="table-skeleton" aria-label="加载中">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="table-skeleton-row" style={{ width: `${92 - i * 6}%` }} />
            ))}
          </div>
        ) : (
          // 首屏查询被用户中断：没有可展示的数据，给可重试的中性提示，
          // 否则 result 为 null 会让骨架一直挂着（看起来像卡死）
          <div className="table-skeleton-hint">查询已取消，点击「刷新」重新加载</div>
        ))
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

      {importOpen && (
        <ImportTableModal
          connectionId={connectionId}
          database={database}
          schema={schema}
          table={table}
          kind={kind}
          onImported={() => void handleRefresh()}
          onClose={() => setImportOpen(false)}
        />
      )}
    </div>
  );
}
